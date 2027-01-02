# Design an LLM Inference Platform

!!! abstract "The problem in one minute"
    Build a multi-tenant API that serves chat completions from large language models, like the APIs
    behind commercial LLM products or an internal platform that a large company offers to its
    product teams. It looks like a stateless request/response service with a GPU behind it. It is not.
    Each request runs for seconds, streams tokens back one at a time, and holds a large, growing chunk
    of GPU memory (the **KV cache**) the whole time. The hardware costs thousands of dollars per GPU per
    month, so utilization is the business model. The design is governed by GPU memory arithmetic and
    by two very different phases of inference: **prefill** (compute-bound, sets time to first token) and
    **decode** (memory-bandwidth-bound, sets streaming speed). Continuous batching, paged KV memory,
    prefix caching, cache-aware routing, token-based quotas and careful autoscaling around multi-minute
    cold starts are the tools that make it work.

## 1. Clarify the problem

| Question you ask | Assumed answer |
|---|---|
| Which API shape? | Chat completions: a list of messages in, generated text out, streamed by default. Stateless: the client sends the whole conversation each time. |
| Which models? | A fleet: one flagship ~70B dense model, a few smaller models (~8B), and many fine-tuned variants. Assume we serve open-weight models on our own GPUs. (The largest open-weight models are now trillion-parameter mixture-of-experts; the dense model keeps the arithmetic readable, and §3.6 shows what changes.) |
| Scale? | ~100M requests/day. Average 1,500 input tokens and 300 output tokens per request. |
| Latency targets? | Interactive tier: p99 time to first token (TTFT) < 1 s for prompts under 4K tokens, and p99 inter-token latency (ITL) < 50 ms. Batch tier: throughput-optimized, completes within 24 h. |
| Context length? | Up to 128K tokens, but most prompts are under 4K. |
| Multi-tenant? | Yes. Per-tenant rate limits in requests and tokens, priority tiers, usage-based billing. |
| Safety? | Input and output policy filters are required. Content moderation models already exist and we integrate them. |
| Training or fine-tuning? | Out of scope. We serve models that are already trained. |

## 2. Requirements

**Functional**

- `POST /v1/chat/completions` with model, messages, sampling parameters, `max_tokens`, `stream`.
- Streaming responses via Server-Sent Events (SSE). Non-streaming also supported.
- Per-tenant API keys, quotas in requests per minute (RPM) and tokens per minute (TPM), usage metering.
- Multiple models and versions, with routing by model name and gradual rollout of new versions.
- Cancellation: if the client disconnects, stop generating.
- A batch API for offline jobs at lower cost.

**Non-functional**

- Interactive tier: TTFT p99 < 1 s (prompts ≤ 4K), ITL p99 < 50 ms, availability 99.9%.
- **Cost efficiency** is a first-class requirement: GPU utilization and cost per million tokens are
  tracked like latency.
- Isolation: one tenant's 100K-token prompts must not ruin everyone's latency.
- Safety: no output bypasses the policy filter. Abuse and prompt-injection signals are logged.
- Observability per request: queue time, prefill time, decode time, token counts, cache hits.

**Out of scope:** training, retrieval-augmented generation pipelines, agent tool execution, and
storing conversation history (clients own state).

## 3. Back-of-the-envelope estimates

All numbers below are **planning estimates under stated assumptions**. Real numbers vary with model,
engine, hardware generation and workload. Measure your own before committing budgets.

**Assumed model.** A ~70B-parameter dense transformer shaped like the Llama 3 70B family: 80 layers,
64 query heads, **8 key/value heads (grouped-query attention)**, head dimension 128, weights and KV
cache in 16-bit precision (2 bytes).

**Assumed hardware.** Nodes of 8 GPUs with 80 GB of HBM each (H100-class): 640 GB per node, about 3.35
TB/s memory bandwidth and ~1,000 dense BF16 TFLOPS per GPU (vendor peak figures). The H100 is two
generations old but still widely rented, and its ratios teach the right lessons. §3.6 redoes the numbers for
newer parts.

### 3.1 Traffic

$$
\frac{10^8 \text{ requests/day}}{10^5 \text{ s/day}} = 1{,}000 \text{ req/s average}, \quad \approx 3{,}000 \text{ req/s peak}
$$

- Output tokens: \(3{,}000 \times 300 = 9 \times 10^5\) tokens/s at peak.
- Input tokens: \(3{,}000 \times 1{,}500 = 4.5 \times 10^6\) tokens/s at peak.

### 3.2 GPU memory: weights + KV cache

**Weights:** \(70 \times 10^9 \times 2\ \text{B} = 140\) GB. They don't fit on one 80 GB GPU, so you shard the
model across GPUs with tensor parallelism. With 8-way tensor parallelism (TP = 8), each GPU holds 17.5 GB.

**KV cache per token.** Every layer stores a key and a value vector per KV head for every token in
the context:

$$
\text{KV bytes per token} = 2 \times \text{layers} \times \text{kv heads} \times \text{head dim} \times \text{bytes}
$$

$$
= 2 \times 80 \times 8 \times 128 \times 2 = 327{,}680\ \text{B} \approx 0.33\ \text{MB}
$$

Some consequences:

| Context | KV cache for one sequence |
|---|---|
| 4K tokens | \(4{,}096 \times 0.33\ \text{MB} \approx 1.3\) GB |
| 32K tokens | ≈ 10.7 GB |
| 128K tokens | ≈ 43 GB, more than half of one GPU |

**Without GQA**, with all 64 heads keeping their own K and V, the per-token cost would be 8x larger
(≈ 2.6 MB). That is why modern models use grouped-query attention: it is a serving-cost decision built
into the architecture.

**Concurrency per node.** Reserve ~10% of HBM for activations, CUDA graphs and fragmentation:

$$
640 \times 0.9 - 140 \approx 436\ \text{GB for KV cache} \;\Rightarrow\; \frac{436 \times 10^9}{327{,}680} \approx 1.3\text{M tokens}
$$

At an average of 4K tokens of context per sequence, that is **~325 concurrent sequences per node**.
With 8-bit KV cache it doubles. Without GQA, it drops to ~40. One 128K-context request occupies the
space of 32 typical ones, which is why long-context requests need their own admission rules.

### 3.3 Decode speed: memory bandwidth bound

Generating one token for every sequence in the batch requires reading **all the weights** once (plus
each sequence's KV cache). Per GPU with TP = 8, at a batch of 128 sequences averaging 2K tokens of context:

$$
\underbrace{\frac{17.5\ \text{GB}}{3.35\ \text{TB/s}}}_{\text{weights}} + \underbrace{\frac{128 \times 2{,}048 \times 0.33\ \text{MB} / 8}{3.35\ \text{TB/s}}}_{\text{KV}} \approx 5.2\ \text{ms} + 3.2\ \text{ms} \approx 8.4\ \text{ms}
$$

That is an ideal lower bound. With ~60% achieved bandwidth plus inter-GPU all-reduce costs, plan for
**~15 ms per decode step**, so ~65 tokens/s per stream and \(128 \times 65 \approx 8{,}000\) tokens/s per node.
Leaving room for prefill interference and partially full batches, **plan on ~5,000 output tokens/s per
node.**

The key insight is the batching math. At batch size 1, the GPU reads 140 GB of weights to produce one
token. At batch 128 it reads the same weights and produces 128 tokens. Decode's arithmetic intensity
is roughly *B* FLOPs per byte of weights read. An H100-class GPU has a ratio of about
\(1{,}000\ \text{TFLOPS} / 3.35\ \text{TB/s} \approx 300\) FLOPs/byte, so decode stays memory-bound
until the batch reaches a few hundred sequences. **Larger batches are almost free throughput, until KV
memory runs out.** (Only the weight reads are shared: each sequence's KV cache is still read on every
step, so step time grows with batch × context, as the 3.2 ms KV term above shows.) That is why the KV
cache, not compute, limits throughput.

### 3.4 Prefill speed: compute bound

A forward pass costs about \(2 \times \text{params}\) FLOPs per token. A 2,000-token prompt:

$$
2 \times 70 \times 10^9 \times 2{,}000 = 2.8 \times 10^{14}\ \text{FLOPs}
$$

The node peak is \(8 \times 10^{15}\) FLOP/s. At ~50% utilization that is \(4 \times 10^{15}\), so **~70 ms of
prefill**. A 32K-token prompt takes over 1 s, and more because attention cost grows quadratically. Node
prefill throughput is about \(4 \times 10^{15} / 1.4 \times 10^{11} \approx 28{,}000\) input tokens/s.

### 3.5 Fleet size and cost per million tokens

- Decode at peak: \(9 \times 10^5 / 5{,}000 = 180\) nodes.
- Prefill at peak: \(4.5 \times 10^6\) tokens/s. With a 50% prefix-cache hit rate, 2.25M tokens/s
  must be computed. \(2.25 \times 10^6 / 28{,}000 \approx 80\) node-equivalents.
- Total ≈ **260 nodes ≈ 2,100 GPUs** at peak for the flagship model alone.
- Concurrency check with Little's law: end-to-end latency ≈ 0.5 s TTFT + 300 × 15 ms ≈ 5 s, so
  \(3{,}000 \times 5 = 15{,}000\) concurrent streams. That is ~80 per decode node, well under the
  ~325 KV limit, so at this mix we are bandwidth-bound, not memory-bound. Long contexts would change that.

**Cost.** Assume $2.50 per GPU-hour, a placeholder for owned or long-commitment capacity, so $20 per
node-hour. On-demand is dearer, and prices rose through late 2026: one
[index of public list prices](https://getdeploying.com/gpu-price-index) showed medians of about $3.90 for
an H100 and $8.40 for a B200 in the last week of December 2026. Costs below scale linearly, so
multiply by ~1.6 for on-demand H100s:

$$
\text{output: } \frac{\$20}{5{,}000 \times 3{,}600 \text{ tokens}} = \frac{\$20}{18\text{M}} \approx \$1.10 \text{ per million tokens at 100\% utilization}
$$

$$
\text{input: } \frac{\$20}{28{,}000 \times 3{,}600} = \frac{\$20}{100\text{M}} \approx \$0.20 \text{ per million tokens}
$$

At a realistic ~50% average utilization, double both numbers. Two lessons come straight out of the
arithmetic. **Output tokens cost several times more than input tokens**, which is why public price
lists charge more for them. And **utilization is the single biggest cost lever**. See
[Capacity, Performance & Cost](../operations/capacity-cost.md) and the
[estimation calculator](../labs/estimation-calculator.md).

### 3.6 What changes with newer GPUs, mixture-of-experts and agents

**Newer GPUs add memory and bandwidth faster than this model needs them.** Same 70B model at 16-bit on
8 GPUs, using the formulas above:

| GPU (8 per node) | HBM per GPU | Bandwidth per GPU | KV room per node | Time to read the weights once |
|---|---|---|---|---|
| H100 | 80 GB | 3.35 TB/s | 436 GB (~1.3M tokens) | 5.2 ms |
| [H200](https://www.nvidia.com/en-us/data-center/h200/) | 141 GB | 4.8 TB/s | 875 GB (~2.7M tokens) | 3.6 ms |
| [B200](https://docs.nvidia.com/dgx/dgxb200-user-guide/introduction-to-dgxb200.html) | 180 GB | 8 TB/s | 1,156 GB (~3.5M tokens) | 2.2 ms |
| [Rubin (HGX)](https://www.nvidia.com/en-us/data-center/hgx/), ramping since 2026 | 288 GB | ~16 TB/s | 1,934 GB (~5.9M tokens) | 1.1 ms |

Compare GPUs on **cost per token at your SLO**, not per hour: a B200 that rents for about twice an
H100 has 2.4x the bandwidth and 2.7x the KV room, so it wins only if you can fill the larger batch.

**Mixture-of-experts (MoE) splits "model size" into two numbers.** Each token passes through only a few
experts, so compute follows the *active* parameters while memory follows the *total*.
[DeepSeek-V4-Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro) (April 2026) has 1.6T parameters,
49B active, and ships in mixed 4-bit and 8-bit precision at about 865 GB. Against our dense 70B:

- **Compute per token is lower**: \(2 \times 49 = 98\) GFLOPs versus 140.
- **Weights are 6x larger.** They don't fit on an H100 node at all. On a B200 node they leave
  \(1{,}296 - 865 \approx 430\) GB for KV cache.
- **Decode needs far bigger batches.** A large batch touches nearly every expert, so a step reads close
  to all 865 GB: up to ~14 ms on 8 B200s versus 2.2 ms for the dense model. This is why MoE fleets
  spread experts over many GPUs (**wide expert parallelism**, often a 72-GPU NVLink rack) and batch
  across all of them. The new failure mode is a hot expert, which needs replication and rebalancing.
- **KV cache per token is architecture-specific.** Compressed and linear attention variants break the
  GQA formula. DeepSeek claims V4-Pro needs 10% of its predecessor's KV cache at 1M tokens of context.
  Read the model card before you size anything.

**Agents and reasoning change the traffic shape.** Chat averages 5 input tokens per output token in our
assumptions. Agent loops resend a growing transcript on every step: one set of coding-agent traces
averaged [131 input tokens per output token with a 94% cacheable prefix](https://vllm.ai/blog/2026-05-06-mooncake-store).
There the KV cache hit rate, not raw prefill speed, decides cost (§7.4). Reasoning models push the other
way, producing long hidden outputs before the first visible token. So measure time to first *visible*
token separately, count reasoning tokens in quotas and bills, and re-plan decode capacity from the
measured output length, not from the length of the answer.

## 4. API design

```http
POST /v1/chat/completions
Authorization: Bearer sk_live_...
{
  "model": "flagship-70b",
  "messages": [{"role": "system", "content": "You are a support assistant..."},
               {"role": "user", "content": "Where is my order?"}],
  "max_tokens": 512,
  "temperature": 0.2,
  "stream": true
}

HTTP/1.1 200 OK
Content-Type: text/event-stream

data: {"id":"req_9f2","delta":{"content":"Your"},"index":0}

data: {"id":"req_9f2","delta":{"content":" order"},"index":0}

data: {"id":"req_9f2","finish_reason":"stop",
       "usage":{"input_tokens":1412,"cached_input_tokens":1024,"output_tokens":87}}
```

- **SSE over HTTP** is the common choice: it's one-directional (exactly what streaming tokens need),
  works through proxies and load balancers, and reconnect semantics are simple. WebSockets add
  bidirectionality you don't need here. See [Networking for Architects](../foundations/networking.md).
- **Errors mid-stream** are sent as a final error event, because the HTTP status (200) was already sent.
- **Usage in the final event** includes cached input tokens, so clients can see the discount for
  prompt caching.
- **Rate-limit headers** expose remaining requests and tokens, and 429 responses carry `Retry-After`.
- The **batch API** accepts a file of requests and returns results within a window, at a discount,
  because the platform can schedule them into idle capacity.

## 5. Data model

The serving path is **stateless with respect to conversations**. The only large state is soft state
on GPUs (KV caches), which can always be recomputed.

| Entity | Key | Store | Notes |
|---|---|---|---|
| Tenant, API key, tier | `api_key_hash` | Relational DB, cached at the gateway | Key lookup must not hit the DB per request |
| Quota config and counters | `(tenant, model, window)` | Redis or the rate-limiter service | Token buckets in RPM and TPM (see [Rate Limiting](../building-blocks/rate-limiting.md)) |
| Model registry | `(model, version)` | Relational DB | Weights URI, tokenizer, GPU type, TP/PP degree, min/max replicas, rollout percentage |
| Replica registry | `replica_id` | Service discovery | Model, health, KV utilization, queue depth, cached prefix hashes |
| Usage records | `request_id` | Kafka → data warehouse | Input, cached and output tokens, latency breakdown, used for billing and analytics |
| Weights | `(model, version)` | Object storage + node-local NVMe cache | 140 GB per 70B model at 16-bit |
| KV cache blocks | `(replica, block_id)` | GPU HBM (optionally CPU RAM or SSD tier) | Paged, reference-counted, evictable |

## 6. High-level design

```mermaid
flowchart LR
    Client["Clients<br/>SDKs, apps"] --> Edge["Global LB<br/>TLS, geo routing"]
    Edge --> GW["API gateway<br/>auth, token quotas"]
    GW --> Safe["Input safety filter"]
    Safe --> Router["Model router<br/>KV-cache-aware"]
    Router --> PoolA["Flagship 70B pool<br/>8-GPU replicas"]
    Router --> PoolB["Small model pool<br/>1-GPU replicas"]
    Router --> PoolC["Fine-tune pool<br/>shared base + adapters"]
    PoolA -->|"token stream"| OutF["Streaming output filter"]
    PoolB -->|"token stream"| OutF
    PoolC -->|"token stream"| OutF
    OutF -->|"SSE"| GW
    GW --> Meter[["Kafka usage events"]]
    Meter --> Bill[("Billing and analytics")]
    Reg[("Model registry")] -.-> Router
    Auto["Autoscaler<br/>warm pools"] -.-> PoolA
    Store[("Object storage<br/>weights")] -.->|"load on start"| PoolA
```

**Request path.**

1. **Edge / global load balancer** terminates TLS and routes to the nearest healthy region (see
   [Load Balancing](../building-blocks/load-balancing.md)). Connections are long-lived (seconds to
   minutes), so idle timeouts and connection limits are configured for streaming.
2. **API gateway** authenticates the key (cached), counts prompt tokens with the model's tokenizer,
   and runs token-based admission control (§7.5). It rejects with 429 before any GPU work is spent.
   See [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).
3. **Input safety filter**: a small classifier model checks policy violations and obvious prompt
   injection patterns. It is fast (tens of ms) and runs on cheaper GPUs or CPUs.
4. **Router** picks a replica of the requested model based on load (queue depth, KV utilization) and
   **prefix affinity**, meaning the replica most likely to already have this prompt's prefix cached (§7.4).
5. **Model server**: the inference engine (vLLM, SGLang, TensorRT-LLM and similar) queues the
   request, runs prefill, then joins it into the continuously batched decode loop. Tokens stream out
   as they are produced.
6. **Output filter** checks the stream in small chunks (with a short hold-back buffer) and can
   terminate the stream on a violation.
7. On completion, the gateway emits a usage event (exact token counts) to Kafka, refunds unused
   reserved tokens to the tenant's bucket, and the billing pipeline aggregates usage.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Router
    participant E as Engine replica
    participant F as Output filter
    C->>G: POST chat completion, stream=true
    G->>G: auth, count 1412 prompt tokens, reserve 1412+512 TPM
    G->>R: route(model, prefix hash)
    R->>E: enqueue on replica with cached prefix
    Note over E: prefill 388 uncached tokens, reuse 1024 cached
    E-->>F: token 1
    F-->>G: chunk
    G-->>C: SSE data (TTFT about 150 ms)
    loop each decode step, about 15 ms
        E-->>F: next token
        F-->>G: chunk
        G-->>C: SSE data
    end
    alt client disconnects
        G->>E: cancel request, free KV blocks
    else finish
        E-->>G: finish_reason stop, usage
        G->>G: refund 425 unused tokens to bucket
        G-->>C: final event with usage
    end
```

## 7. Deep dives

### 7.1 Continuous batching and the engine's scheduler

**Static batching** (wait for N requests, run them together until all finish) wastes the GPU:
sequences finish at different lengths, and new requests wait for the slowest sequence in the batch.
**Continuous batching**, introduced as *iteration-level scheduling* in the Orca paper (OSDI 2022),
makes scheduling decisions at every decode step. Finished sequences leave the batch immediately, and
waiting requests join at the next iteration. Anyscale's benchmark reported large throughput gains from
continuous batching over naive static batching on their test setup. The exact multiple depends on the
workload's length variance.

The scheduler balances three queues every iteration:

- **Running** sequences in decode (each needs KV space for one more token).
- **Waiting** requests that need a prefill.
- **Preempted** sequences whose KV blocks were evicted under memory pressure. They are re-admitted
  later by recomputing their KV cache (re-prefilling prompt + generated tokens) or by swapping it back
  from CPU memory.

**Prefill interference.** A 32K-token prefill takes over a second of GPU time. If it runs as one step,
every decoding stream on that replica stalls and ITL spikes. **Chunked prefill** (as in Sarathi-Serve)
splits long prefills into chunks of a few hundred to a few thousand tokens and mixes them with decode
steps, bounding the stall per iteration. The trade-off is a slightly longer TTFT for the long request
in exchange for smooth ITL for everyone else.

### 7.2 PagedAttention: managing KV memory like virtual memory

Early servers reserved a contiguous KV buffer of `max_tokens + prompt` per request. Since most requests
stop early, much of that memory sat reserved but unused, and fragmentation capped the batch size.
**PagedAttention** (Kwon et al., SOSP 2023, the vLLM paper) borrows from operating system virtual
memory:

- The KV cache is split into fixed-size **blocks** (for example 16 tokens each). A per-sequence
  **block table** maps logical token positions to physical blocks anywhere in HBM.
- Blocks are allocated **on demand** as a sequence grows, so waste is limited to the last, partially
  filled block.
- Blocks are **reference-counted and shareable**: sequences with the same prompt prefix (parallel
  samples, beam search, a common system prompt) point to the same physical blocks, with copy-on-write
  when they diverge.

The paper reports 2–4x throughput improvements over earlier systems at the same latency, mostly
because near-zero waste allows much larger batches, which, as §3.3 showed, are almost free throughput.

### 7.3 Prefill/decode disaggregation

Prefill is compute-bound and decode is bandwidth-bound, but colocating them forces one configuration
to serve both and lets them interfere. **Disaggregation** runs them on separate pools: prefill
replicas compute the prompt's KV cache, transfer it to a decode replica, and the decode replica
streams the tokens. DistServe and Splitwise (both 2023–2024) showed that this improves *goodput*, the
rate of requests that meet both TTFT and ITL targets, and allows different hardware or parallelism per phase.
Since then it has moved from papers into standard open-source tooling: vLLM and SGLang support it, and
[NVIDIA Dynamo](https://docs.nvidia.com/dynamo/) and [llm-d](https://llm-d.ai/) (a CNCF Sandbox project,
1.0 in October 2026) package routing, KV transfer and scaling around those engines on Kubernetes.

```mermaid
flowchart LR
    Req["Request"] --> Sch["Disaggregation-aware router"]
    Sch --> P1["Prefill pool<br/>compute-optimized, large chunks"]
    P1 -->|"KV cache transfer RDMA"| D1["Decode pool<br/>large batches, memory-heavy"]
    D1 -->|"tokens"| Out["Stream to client"]
    Sch -.->|"short prompts: colocated path"| D1
```

**Is the transfer affordable?** A 4K-token prompt's KV cache is ~1.3 GB (§3.2). Over a 400 Gb/s
(~50 GB/s) RDMA link that is ~27 ms, and the transfer can be pipelined layer by layer while prefill
continues. For short prompts the transfer overhead outweighs the benefit, so a practical router sends
short prompts down a colocated path.

| | Colocated + chunked prefill | Disaggregated |
|---|---|---|
| Simplicity | One pool, one config | Two pools, KV transfer, pool-ratio tuning |
| TTFT vs ITL control | Coupled. Chunk size trades one for the other. | Independent tuning per phase |
| Hardware flexibility | Same GPU for both | Can use different GPU types or parallelism per phase |
| Network needs | Standard | High-bandwidth interconnect between pools |
| When to choose | Small/medium fleets, short prompts | Large fleets, long prompts, strict SLOs on both metrics |

### 7.4 Prefix caching and KV-cache-aware routing

Many requests share long prefixes: a product's 2,000-token system prompt, few-shot examples, or the
earlier turns of a conversation the client resends every turn. Prefix caching keeps those KV blocks
after the request finishes. vLLM implements automatic prefix caching by hashing token blocks, and
SGLang's RadixAttention keeps prefixes in a radix tree with LRU eviction. A hit skips prefill for the
cached part, which reduces TTFT and GPU cost, and is why providers can discount cached input tokens.

The cache only helps if the request **lands on the replica that holds the prefix**. Round-robin
spreads a tenant's requests across replicas, so every replica caches the same prefix and the hit rate
falls with fleet size. The router therefore:

1. Hashes the first N token blocks of the prompt (the system prompt and the earliest turns).
2. Uses **consistent hashing with bounded load** on that hash to pick a preferred replica, falling
   back to the next one when the preferred replica's queue or KV usage exceeds a threshold. See
   [Partitioning & Consistent Hashing](../building-blocks/partitioning.md) and the
   [consistent hashing lab](../labs/consistent-hashing.md).
3. Optionally keeps a global index of which replicas hold which prefix hashes, updated as replicas
   report evictions. That is more precise but more machinery.

**KV cache tiering.** Agent sessions pause for a tool call or a human and then return with the same long
prefix, which HBM has evicted by then. Offload cold blocks to CPU RAM, local SSD or a shared cache pool
and load them back on a hit. It pays when loading beats recomputing: a 32K-token prefix is ~10.7 GB,
~0.2 s over a 50 GB/s link versus more than 1 s of prefill on a whole node. A shared pool also frees the
router from pinning a session to one replica. Key cache entries by tenant as well as tokens, because a
cross-tenant hit is visible in TTFT and leaks that someone else sent the same prompt.

| Routing policy | Cache hit rate | Load balance | Risk |
|---|---|---|---|
| Round robin / least connections | low, falls with fleet size | excellent | wasted prefill compute |
| Pure prefix hashing | high | poor (a hot system prompt overloads one replica) | hotspots, head-of-line blocking |
| Prefix hashing + bounded load | high | good | slight complexity |
| Global prefix index + cost model | highest | good | stale index, more moving parts |

Compare with the [load balancer lab](../labs/load-balancer.md): with LLMs, "least loaded" has to mean
KV memory and queued prefill tokens, not open connections.

### 7.5 Admission control and rate limiting in tokens

Requests vary in cost by 1,000x (a 50-token question vs a 100K-token document with 4K output), so
RPM limits alone are meaningless. Use **two token buckets per tenant and model**:

- **TPM (tokens per minute):** at admission, reserve `prompt_tokens + max_tokens`. When the request
  finishes, refund `max_tokens − actual_output`. Reserving the maximum prevents one tenant from
  starting 1,000 huge generations that would blow the budget mid-stream. The refund keeps honest
  clients from being penalized for a generous `max_tokens`. Charge cached input tokens at a lower
  weight, or agent traffic exhausts a quota that reflects almost no GPU work.
- **RPM:** limits request-level overhead and abuse.
- **Concurrency limit** per tenant, which protects KV memory directly.
- **Priority tiers:** interactive traffic preempts batch traffic in the engine's scheduler. The batch
  API fills idle capacity and is the main tool for keeping utilization high off-peak.

Rate limiting across a fleet of gateways needs a shared counter service. See the
[distributed rate limiter case study](rate-limiter.md) and the [rate-limiter lab](../labs/rate-limiter.md).
**Load shedding:** when the estimated queue wait would already break the TTFT SLO, fail fast with 429
and `Retry-After` rather than queue the request. A request that will time out anyway only wastes GPU
time. See [Resilience Patterns](../patterns/resilience.md).

### 7.6 Model parallelism, speculative decoding and the multi-model fleet

**Parallelism basics.**

- **Tensor parallelism** (Megatron-style) splits each layer's weight matrices across GPUs. Every layer
  needs all-reduce communication, so it stays inside a node on NVLink-class links. TP lowers per-GPU
  memory and latency but adds communication.
- **Pipeline parallelism** places different layers on different GPUs or nodes. Communication is only
  between stages, which tolerates slower cross-node links, but it adds per-stage latency and needs
  micro-batching to avoid idle "bubbles".
- **Data parallelism** means independent replicas, which is how you scale throughput.
- **Expert parallelism** places a mixture-of-experts model's experts on different GPUs, usually with
  data-parallel attention layers. It needs an all-to-all exchange per layer, so keep it inside one
  NVLink domain where you can (§3.6).

For our 70B model: TP = 8 in one node at 16-bit, or TP = 4 with 8-bit weights (70 GB) on half a node.
The second option doubles replicas per node but leaves less KV memory per replica. Dense models too
big for one node combine TP inside a node with PP across nodes; large MoE models use expert parallelism.

**Speculative decoding.** A small draft model (or extra prediction heads) proposes *k* tokens, and the
large model verifies all of them in **one** forward pass. In practice the draft is now usually a small
head trained on the target model's own hidden states ([EAGLE-3](https://arxiv.org/abs/2503.01840)) or
shipped with the model, not a separate smaller LLM. Because decode is memory-bound, verifying
*k + 1* positions costs about the same as generating one. A rejection-sampling acceptance rule keeps
the output distribution identical to the large model's. Leviathan et al. report 2–3x speedups on
T5-XXL with identical outputs. If each draft token is accepted with probability α, the expected
number of tokens per target pass is

$$
\frac{1 - \alpha^{k+1}}{1 - \alpha}, \quad \text{for example } \alpha = 0.7,\ k = 4 \Rightarrow \frac{1 - 0.168}{0.3} \approx 2.8
$$

The catch is that the gain shrinks at large batch sizes, where decode approaches being compute-bound and
the "free" verification is no longer free. It helps most for latency-sensitive, low-batch traffic.
Enable it per pool, not globally.

**Multi-model fleet.**

- **Placement:** bin-pack models onto GPU types. Small models fit on one GPU. Large ones need full
  nodes. Popular models stay warm with minimum replicas. Long-tail models scale to zero and accept a
  cold start.
- **Fine-tuned variants:** serve many low-rank adapters (LoRA) on a shared base model replica,
  loading adapters dynamically, instead of a full copy of the weights per customer. This turns
  hundreds of "models" into one pool.
- **Versioning and rollout:** a new model version is a capacity event (it needs its own warm
  replicas) and a quality event. Canary by traffic percentage, and gate promotion on **quality
  evaluations and safety metrics**, not just error rates. A model that answers wrongly returns
  HTTP 200. See [Deployment & Release Engineering](../operations/deployment.md).

### 7.7 Autoscaling with multi-minute cold starts

A new 70B replica must: get a GPU node (possibly minutes from a cloud provider, or not available at
all), pull a multi-GB container image, load 140 GB of weights (at 1–2 GB/s from object storage that
is 70–140 s, at several GB/s from local NVMe 20–45 s), initialize the engine and capture CUDA graphs,
then warm up. **Plan for 2–10 minutes.** Reactive autoscaling on CPU-style metrics is far too slow.

- **Scale on the right signals:** queue time, KV utilization, and tokens/s against capacity, not GPU
  "utilization", which reads near 100% even when work is queuing.
- **Predictive scaling** from daily and weekly traffic curves, plus a **warm buffer** (for example
  15–20% headroom) for unpredicted spikes.
- **Make starts faster:** pre-stage weights on node-local disks, distribute weights peer-to-peer
  within a cluster, use snapshot-based engine startup where supported, and keep a pool of standby
  nodes with weights loaded but not serving.
- **Degrade instead of failing:** during a spike, shed batch traffic first, cap `max_tokens` for
  low tiers, or route a tenant to a smaller model if their contract allows.
- **GPU supply is a capacity-planning problem,** not an autoscaling problem: reserved capacity for the
  baseline, spot or preemptible capacity for batch. See [Borg](../papers/borg.md) for priority and
  quota ideas that carry over directly.

## 8. Scaling and evolution

| Stage | Traffic | Design | What breaks first |
|---|---|---|---|
| **v1** | 10 req/s, one model | A few replicas of an open-source engine behind a simple gateway. Static API keys. Round-robin. | Tail TTFT when a long prompt arrives. No token quotas, so one tenant can starve others. |
| **v2** | 300 req/s, a few models | Token-based quotas, continuous batching + paged KV engine, prefix caching, least-KV-loaded routing, usage metering via Kafka, safety filters | Cache hit rate falls as replicas grow. Cold starts during traffic spikes. |
| **v3** | 3,000 req/s, fleet of models | Prefix-affinity routing with bounded load, chunked prefill, warm pools + predictive scaling, multi-LoRA serving, batch tier filling troughs | GPU supply, long-context tenants, cost per token |
| **v4** | Multi-region, 10K+ req/s | Prefill/decode disaggregation for flagship models, rack-scale MoE replicas, KV cache tiering (HBM → CPU RAM → SSD), cells per region and tenant group, cross-region overflow for batch | Interconnect bandwidth, operational complexity, regional GPU shortages |

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| GPU hardware fault (ECC errors, fallen off bus, NVLink failure) | The whole TP group (8 GPUs) fails. In-flight streams die. | Engine errors, GPU health telemetry (for example DCGM) | Drain and replace the node. The gateway retries non-streamed requests. Streams end with a retriable error, or resume by re-prefilling prompt + emitted tokens on another replica. |
| KV memory exhausted | Preemption thrashing, then TTFT and ITL explode | KV utilization, preemption rate | Admission control by KV budget, cap context per tier, a separate long-context pool |
| Long-prompt noisy neighbor | ITL spikes for everyone on the replica | Per-replica ITL p99, prefill tokens per step | Chunked prefill, per-tenant fair scheduling, long-context routing to a dedicated pool |
| Hot prefix overloads one replica | Head-of-line queueing | Queue depth skew | Bounded-load consistent hashing, replicate hot prefixes |
| Cold start during a spike | 429s or timeouts for minutes | Queue time, pending replicas | Warm buffer, predictive scaling, shed batch tier first |
| Client disconnects but generation continues | Wasted GPU time | Orphaned-stream count | Propagate cancellation from gateway to engine. Free KV blocks immediately. |
| Slow client reading the SSE stream | Server buffers grow, connections pile up | Per-connection buffer size | Bounded buffers. Disconnect very slow readers. Never block the decode loop on network writes. |
| Bad model version | Wrong or unsafe answers with HTTP 200 | Online evals, safety-filter trigger rate, user feedback | Canary with eval gates, instant rollback via registry pointer |
| Tokenizer mismatch between gateway and model | Wrong quota accounting, broken prompts | Token count diff between gateway and engine | Version the tokenizer with the model in the registry |
| Retry storm after a regional incident | Duplicate expensive generations | Retry ratio | Client retry budgets with jitter, gateway-side dedupe on request idempotency key |
| Safety service outage | Fail open (unsafe output) or fail closed (outage) | Filter error rate | Fail closed for high-risk tiers. Run redundant lightweight classifiers inline. Explicit, documented policy. |

**Observability.** Per request, record queue time, prefill time (cached and uncached tokens),
TTFT, ITL distribution, output tokens, finish reason, replica, model version and filter actions.
Per replica, record batch size, KV utilization, preemptions, prefix-cache hit rate, tokens/s and GPU
health. Fleet-wide, track **goodput** (requests per second that met both SLOs), **cost per million
tokens** by model and tier, and utilization. Latency alone hides the business problem. See
[Observability](../operations/observability.md), [SRE Practices](../operations/sre.md) and
[Security Architecture](../operations/security.md) for secrets, tenant isolation and abuse handling.

## 10. Trade-offs and alternatives

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Batch size | Large (throughput, low cost) | Small (low ITL) | Set per tier. Interactive pools cap batch size to meet ITL. Batch pools max it out. |
| Precision | 16-bit | 8-bit (or 4-bit) weights, 8-bit KV | Each halving doubles capacity. 8-bit floating point is a common production default, and some models now ship natively in 4-bit. If you quantize a 16-bit model yourself, validate quality per task first. |
| Prefill/decode | Colocated + chunked prefill | Disaggregated pools | Disaggregate at large scale with long prompts and strict dual SLOs |
| Routing | Load-only | Prefix-affinity + bounded load | Prefix affinity once system prompts and multi-turn traffic dominate |
| Streaming transport | SSE | WebSockets / gRPC streams | SSE for public HTTP APIs. gRPC internally. |
| Build vs buy | Self-host open-weight models | Use a hosted model API | Self-host for control, data residency, cost at high steady volume. Hosted for frontier quality and zero ops. |
| Scaling | Reactive | Predictive + warm buffer | Always predictive, because cold starts are minutes |

!!! tip "Principal's lens"
    - **Memory arithmetic is the architecture.** Weights + KV cache per token × context × concurrency
      decides replicas, batch sizes, context limits and price. A principal can do this on a whiteboard
      in two minutes and uses it to kill bad ideas early, such as "let's offer 1M context on every tier".
    - **Utilization is the business.** At thousands of GPUs, moving average utilization from 40% to
      60% saves more money than any code optimization. Batch tiers, preemptible work, predictive
      scaling and multi-LoRA consolidation are strategic, not housekeeping.
    - **Separate SLOs per phase.** TTFT and ITL respond to different levers (prefill capacity and
      chunking vs batch size and bandwidth). One "latency" SLO hides which knob to turn.
    - **Quality is an availability dimension.** A model rollout that silently degrades answers is an
      outage nobody pages for. Put evals and safety metrics in the deploy pipeline and on the dashboard
      next to the error rate.
    - **Expect the hardware and engines to change yearly.** Keep the platform's contracts (API,
      quotas, metering, routing signals) stable and treat the engine as a replaceable component behind
      a narrow interface. Today's best engine will not be the best in two years.

## 11. Interview follow-ups

??? question "Why is decode memory-bandwidth-bound while prefill is compute-bound?"
    Prefill processes all prompt tokens in parallel, so each weight read from memory is reused across
    thousands of tokens: high arithmetic intensity, limited by FLOPs. Decode produces one token per
    sequence per step, so the entire weight set is read for just *B* tokens (the batch size). Until
    *B* reaches a few hundred, the GPU waits on memory. That is why batching is so effective for
    decode and why KV memory, which caps the batch, is the real constraint.

??? question "Compute the KV cache for one 32K-token request on a 70B GQA model."
    Per token: \(2 \times 80 \times 8 \times 128 \times 2\ \text{B} = 327{,}680\) B ≈ 0.33 MB. Times
    32,768 tokens ≈ 10.7 GB. On an 8-GPU node with ~436 GB of KV space, that one request uses the room
    of about eight 4K-token requests. Without GQA (64 KV heads) it would be ~86 GB.

??? question "The flagship becomes a 1.6T-parameter MoE with 49B active parameters. What changes?"
    Compute per token falls (49B active versus 70B dense), but the weights grow to ~865 GB even in 4-bit
    and 8-bit, so the smallest replica is a whole B200-class node and the efficient one is a rack.
    Batches must be much larger to amortize reading the experts, hot experts need rebalancing, and a
    replica becomes a bigger failure and rollout unit. Recompute KV per token from the model's own
    attention design, not from the GQA formula.

??? question "How would you route requests to maximize prefix cache hits without creating hotspots?"
    Hash the prompt's leading token blocks (the system prompt and earlier turns) and use consistent
    hashing with bounded load: go to the preferred replica unless its queue or KV usage exceeds a
    threshold, then spill to the next replica on the ring. Hot prefixes get replicated to several
    replicas. Measure hit rate and queue skew together.

??? question "A tenant sends 100K-token prompts and everyone's latency gets worse. What do you do?"
    Short term: chunked prefill to bound each step's prefill work, plus per-tenant fair scheduling so
    one tenant's prefills can't monopolize a replica. Structurally: route long-context requests to a
    dedicated pool (different batch sizes, possibly disaggregated prefill), price long context
    accordingly, and enforce per-tenant TPM and concurrency limits that reflect the real cost.

??? question "How do you rate limit when you don't know the output length in advance?"
    Reserve `prompt_tokens + max_tokens` from the tenant's token bucket at admission, then refund the
    unused part when generation finishes. Add a per-tenant concurrency limit to protect KV memory, and
    an RPM limit against request floods. Communicate remaining budgets through headers and return 429
    with `Retry-After` when exceeded.

??? question "What changes if you must autoscale for a product launch tomorrow?"
    Don't rely on reactive autoscaling, since replicas take minutes to start and GPUs may be scarce.
    Reserve capacity ahead of time, pre-stage weights on nodes, warm replicas before the launch, set
    load-shedding priorities (batch tier first), and prepare degraded modes: lower `max_tokens`, or
    fall back to a smaller model for free tiers. Rehearse with a load test that replays a realistic
    prompt-length distribution.

??? question "Does speculative decoding change the model's outputs?"
    With the standard acceptance rule (rejection sampling against the target model's probabilities),
    no: the output distribution is identical to sampling from the target model, as shown by Leviathan
    et al. It changes only latency. The gain depends on the draft acceptance rate and shrinks at high
    batch sizes, so enable it where batches are small and latency matters.

??? question "How do you know a new model version is safe to roll out?"
    Treat it as both a capacity event and a quality event. Run offline evals and safety benchmarks,
    then canary a small traffic percentage with online quality signals (user feedback, safety-filter
    rates, refusal rates, output length shifts) alongside latency and errors. Promote gradually and
    keep instant rollback via a registry pointer. HTTP success rates alone will not catch a worse model.

## References

- Kwon et al., [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180), SOSP 2023 (vLLM).
- Yu et al., [Orca: A Distributed Serving System for Transformer-Based Generative Models](https://www.usenix.org/conference/osdi22/presentation/yu), OSDI 2022 (iteration-level scheduling).
- Zhong et al., [DistServe: Disaggregating Prefill and Decoding for Goodput-optimized Large Language Model Serving](https://arxiv.org/abs/2401.09670).
- Patel et al., [Splitwise: Efficient generative LLM inference using phase splitting](https://arxiv.org/abs/2311.18677).
- Agrawal et al., [Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve](https://arxiv.org/abs/2403.02310) (chunked prefill).
- Zheng et al., [SGLang: Efficient Execution of Structured Language Model Programs](https://arxiv.org/abs/2312.07104) (RadixAttention prefix caching).
- vLLM, [Serving Agentic Workloads at Scale with vLLM x Mooncake](https://vllm.ai/blog/2026-05-06-mooncake-store), 2026 (agent traces, distributed KV cache).
- Li et al., [EAGLE-3: Scaling up Inference Acceleration of Large Language Models via Training-Time Test](https://arxiv.org/abs/2503.01840), 2025.
- Leviathan, Kalman and Matias, [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192).
- Ainslie et al., [GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints](https://arxiv.org/abs/2305.13245).
- Shoeybi et al., [Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism](https://arxiv.org/abs/1909.08053) (tensor parallelism).
- Anyscale, [How continuous batching enables 23x throughput in LLM inference while reducing p50 latency](https://www.anyscale.com/blog/continuous-batching-llm-inference).
- [vLLM documentation](https://docs.vllm.ai/), [NVIDIA Dynamo](https://docs.nvidia.com/dynamo/) and [llm-d](https://llm-d.ai/).
- Related on this site: [Rate Limiting](../building-blocks/rate-limiting.md), [Load Balancing](../building-blocks/load-balancing.md), [Caching](../building-blocks/caching.md), [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md), [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md), [Capacity, Performance & Cost](../operations/capacity-cost.md).
