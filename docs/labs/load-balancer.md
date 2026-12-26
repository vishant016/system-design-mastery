# Lab: Load Balancer Algorithms

!!! abstract "In one minute"
    A load balancer's algorithm decides which server gets the next request, and that choice matters
    most when it is hard: high utilization, uneven request sizes and servers that are not equally fast.
    Random and round robin ignore server state, so they keep sending work to a server that is already
    behind. Least connections looks at every server and picks the least busy one. **Power of two
    choices** (P2C) samples just two servers at random and picks the less busy, which gets most of the
    benefit of least connections while reading only two counters. This lab runs all four on the
    identical request stream so you can compare tail latency directly.

## The model

Each of \( S \) servers is a single FIFO worker. Requests arrive as a Poisson stream at rate
\( \lambda \), chosen so that total utilization is \( \rho = \lambda / \sum_i \mu_i \). Request sizes
are exponential with a mean of 10 ms on a normal server. With slow servers enabled, every fifth server
runs at 35% speed. "Connections" means requests assigned to a server and not yet finished.

**Random.** Each server sees a Poisson stream at \( \lambda/S \), so with identical servers each one is
an independent M/M/1 queue:

$$
W_{\text{random}} = \frac{1/\mu}{1 - \rho}
$$

**Round robin.** Arrivals to each server are more regular (every \( S \)-th request), which helps, but it
still ignores how much work each server has. Both random and round robin send a slow server
\( 1/S \) of the traffic even though it has less than \( 1/S \) of the capacity. Its own utilization is

$$
\rho_{\text{slow}} = \frac{\lambda / S}{s \cdot \mu}
$$

where \( s \) is its speed factor. With 10 servers, two at 35% speed, the slow servers hit
\( \rho_{\text{slow}} \geq 1 \) at only about 40% overall utilization: their queues grow without bound
while the rest of the fleet is mostly idle.

**Least connections.** Always choose the server with the fewest outstanding requests. With fresh
information this approximates one shared queue (join-the-shortest-queue), the best you can do without
knowing request sizes. Its cost is reading state for every server on every decision.

**Power of two choices.** Pick two servers uniformly at random and send to the one with fewer
connections. In the classic "supermarket model" analysis, the fraction of servers with at least
\( k \) queued requests falls from

$$
\rho^{k} \text{ (random)} \quad\text{to}\quad \rho^{\,2^{k}-1} \text{ (two choices)}
$$

a doubly exponential decay: long queues become vanishingly rare. One extra random probe captures most of
the gain; a third adds comparatively little.

## The lab

<div class="sd-lab" id="lab-load-balancer"></div>

All four algorithms see the same arrival times and request sizes; only the routing differs. "Load-info
staleness" models a realistic deployment with many load balancer instances that each learn server load
from periodic reports: least connections and P2C then see counts that are refreshed only every
\( T \) ms instead of live.

## Experiments to try

1. **Baseline.** Defaults: 10 identical servers at 70% load. Random's p99 is about 3× least
   connections' (roughly 150 ms vs 50 ms); round robin sits in between. P2C lands close to least
   connections while reading only two counters per decision.
2. **Low load hides most of it.** Drop the load to 30%. The medians are within about 3 ms of each
   other and round robin, least connections and P2C are nearly tied at p99. An algorithm comparison done
   on a lightly loaded staging cluster tells you little; the differences grow sharply near saturation.
3. **High load separates them.** Raise the load to 90%. Random's p99 goes to around 500 ms while
   least connections stays under 100 ms. The gap is the queueing hockey stick from the
   [Queueing lab](queueing.md): random leaves some servers idle while others queue, wasting capacity.
4. **Add slow servers.** Turn on slow servers at 70% load. Random and round robin collapse: p99 goes
   to tens of seconds and max queue to over a thousand, because the slow servers get 20% of the traffic
   with 8% of the capacity (see the "share to slow servers" column). Least connections and P2C
   automatically route around them. Then find the threshold: at 30% load the slow servers survive
   under round robin; at 40% they do not.
5. **Two servers.** Set servers to 2. P2C and least connections become identical, because "two
   random choices" among two servers is "check both". The interesting regime for P2C is large fleets.
6. **Scale the fleet.** Set 50 servers at 90% load. Least connections' p99 is about 50 ms and P2C's about
   90 ms, while random stays near 400–500 ms. Least connections now reads 50 counters per decision;
   P2C still reads 2.
7. **Stale information (herding).** Back to 10 identical servers at 70%, then raise staleness to
   20, 50 and 100 ms. Least connections gets *worse than random* (p99 around 300 ms at 50 ms staleness): between refreshes every balancer
   sees the same "least loaded" server and sends it everything. P2C degrades gracefully because its
   random sampling spreads requests even when the counts are wrong. Note that at large staleness round
   robin can beat both: with identical servers, stale load data is worse than none.
8. **Stale plus slow.** Turn on slow servers with 50 ms staleness. Round robin is still broken by the
   slow servers, stale least connections herds, and P2C is the best of the four. That combination
   (heterogeneous servers, distributed balancers, imperfect information) is what production looks like.

## What this teaches about real systems

- **The coordination cost is the real reason to prefer P2C.** A single balancer can track exact
  connection counts, but large deployments have many balancer instances (sidecar proxies, client-side
  libraries, L7 fleets). Global least connections would require sharing state on every request.
  P2C works with each balancer's own local view or with lagging reports, and degrades gracefully.
- **Load-blind algorithms fail on heterogeneity.** A server with a noisy neighbor, a cold cache, a
  long GC pause or an older CPU becomes a black hole for round robin. Load-aware routing, outlier
  ejection and per-request timeouts with retries to a different host are the standard defenses.
- **Least connections herds under stale data.** The same failure appears with "route to the region
  with lowest latency" or "send to the least-loaded shard" based on periodic reports. Add randomness
  (pick among the best few) to avoid synchronized decisions.
- **Weights need care.** Weighted round robin can fix known speed differences, but not dynamic ones;
  connection-based signals adapt automatically. Many proxies combine both: weights for known capacity,
  P2C or least-request for the dynamic part.

## Related reading on this site

- [Load Balancing](../building-blocks/load-balancing.md) for L4 vs L7, health checks and global balancing.
- [Concurrency & Queueing Theory](../foundations/concurrency-queueing.md) and the [Queueing lab](queueing.md).
- [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md) (client-side balancing in a mesh).
- [Resilience Patterns](../patterns/resilience.md) (outlier ejection, retries, hedging).
- Case studies: [LLM Inference Platform](../case-studies/llm-serving.md),
  [Chat System](../case-studies/chat-system.md).

## Further reading

- Envoy documentation, *Supported load balancers* (least request uses power of two choices by default):
  <https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers>
