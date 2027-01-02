# Foundations

!!! abstract "In one minute"
    Foundations is the quantitative toolkit everything else on this site rests on: how long operations
    take, how to turn product numbers into capacity, how availability composes, how networks and APIs
    behave, and why queues and utilization govern latency. These pages are short on technology names and
    long on reasoning you will reuse in every building block, case study and interview.

## What this section covers

System design is the discipline of making trade-offs under constraints, and most constraints are
numbers: a latency budget, a request rate, a storage volume, an availability target, a cost ceiling.
Engineers who are vague about those numbers produce designs that are either fragile or wastefully
over-built. Engineers who are fluent in them can reject bad options in seconds and defend good ones with
arithmetic.

The six pages here give you that fluency:

- **Physics and hardware** — what a memory reference, an SSD read, a datacenter round trip and a
  cross-ocean round trip cost, and what those ratios imply for caching, batching and replication.
- **Estimation** — a repeatable method for QPS, storage, bandwidth, cache memory and server counts, with
  four worked examples.
- **Availability** — the nines, serial and parallel composition, MTTR, SLIs/SLOs/SLAs, error budgets and
  burn-rate alerting.
- **Networking** — TCP, TLS, HTTP/1.1 vs 2 vs 3, DNS and anycast, and where the milliseconds go in a
  request.
- **API design** — REST, gRPC, GraphQL and streaming; idempotency, pagination, versioning and error models.
- **Concurrency and queueing** — Little's law, utilization vs latency, thread pools, back-pressure, and
  why systems fall off a cliff near saturation.

## Why it matters

Every later section assumes these ideas. The [caching](../building-blocks/caching.md) page assumes you
know why a DRAM hit beats a network hop by three orders of magnitude. The
[multi-region](../patterns/multi-region-cells.md) page assumes you know the speed-of-light floor on
cross-continent latency. Every [case study](../case-studies/index.md) opens with an estimate in the style
of the estimation page, and every interviewer at senior level and above expects you to do that math
without being prompted.

## Suggested reading order

1. [System design fundamentals](core-concepts.md) — the vocabulary: HLD vs LLD, requirements, the "-ilities",
   latency vs throughput, scaling and state.
2. [From 1 to 1 million users](scaling-journey.md) — the request lifecycle and how an architecture grows.
3. [Latency numbers](latency-numbers.md) — the inputs to all other reasoning.
4. [Back-of-the-envelope estimation](estimation.md) — turn those inputs into capacity; then practice in the
   [estimation calculator lab](../labs/estimation-calculator.md).
5. [Availability, SLIs, SLOs & SLAs](availability-slos.md) — then the
   [availability calculator lab](../labs/availability.md).
6. [Concurrency & queueing theory](concurrency-queueing.md) — then the [queueing lab](../labs/queueing.md).
7. [Networking for architects](networking.md).
8. [API design](api-design.md).

If you are short on time, pages 1–5 are the minimum before any case-study practice. Budget about two
weeks for the whole section at 8–10 hours a week, including labs (see the [12-week plan](../practice/index.md#the-12-week-plan)).

## Pages in this section

<div class="grid cards" markdown>

-   :material-shape-outline:{ .lg .middle } **System Design Fundamentals**

    ---

    HLD vs LLD, functional vs non-functional requirements, availability vs reliability vs durability,
    latency vs throughput, scaling, state, monolith vs microservices, finding bottlenecks.

    [:octicons-arrow-right-24: Read](core-concepts.md)

-   :material-stairs-up:{ .lg .middle } **From 1 to 1 Million Users**

    ---

    The request lifecycle from DNS to database, forward vs reverse proxies, connection pooling, and the
    staged evolution of an architecture as traffic grows.

    [:octicons-arrow-right-24: Read](scaling-journey.md)

-   :material-speedometer:{ .lg .middle } **Latency Numbers**

    ---

    Cache, memory, SSD, network and cross-region latencies; throughput and per-node capacity rules of
    thumb; what each implies for design.

    [:octicons-arrow-right-24: Read](latency-numbers.md)

-   :material-calculator-variant-outline:{ .lg .middle } **Back-of-the-Envelope Estimation**

    ---

    Powers of ten, standard constants, a 7-step method and four worked examples: feed, video, chat,
    metrics.

    [:octicons-arrow-right-24: Read](estimation.md)

-   :material-shield-check-outline:{ .lg .middle } **Availability, SLIs, SLOs & SLAs**

    ---

    The nines, dependency math, MTBF/MTTR, error budgets, multi-window burn-rate alerting, durability.

    [:octicons-arrow-right-24: Read](availability-slos.md)

-   :material-lan:{ .lg .middle } **Networking for Architects**

    ---

    TCP, TLS, HTTP/2 and HTTP/3, DNS, anycast, and where request latency really goes.

    [:octicons-arrow-right-24: Read](networking.md)

-   :material-api:{ .lg .middle } **API Design**

    ---

    REST, gRPC, GraphQL and streaming APIs; idempotency, pagination, versioning and error contracts.

    [:octicons-arrow-right-24: Read](api-design.md)

-   :material-timer-sand:{ .lg .middle } **Concurrency & Queueing Theory**

    ---

    Little's law, utilization and tail latency, thread pools, back-pressure and overload behavior.

    [:octicons-arrow-right-24: Read](concurrency-queueing.md)

</div>

!!! tip "Principal's lens"
    Principals rarely win arguments with opinions; they win with a short calculation everyone can check.
    The habits this section builds — writing assumptions down, keeping a latency budget, computing the
    availability of the critical path, and asking "what is the utilization at peak?" — are the habits
    that let you review a design in ten minutes and find the one number that sinks it.
