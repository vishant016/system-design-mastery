# Message Retries & Dead Letters

!!! abstract "In one minute"
    A consumer reads one partition of a log in order. Some messages fail: a **poison message** fails
    every time, a **transient** error fails once in a while, and a **dependency outage** makes every
    call fail for a while. Where you put the retry decides who pays for it. Retrying in place keeps
    per-key order but blocks every message behind the failing one. Retry topics keep the partition
    moving but let later messages for the same key overtake the failed one, and during a long outage they
    dead-letter messages that were never broken. A circuit breaker that pauses consumption turns the
    outage into lag instead of dead letters, and parking the failed key keeps order without blocking
    the other keys. This lab runs the same seeded stream through all four strategies so you can
    compare lag, latency, dead letters, dependency calls and order violations.

This lab is about a log consumer retrying *messages*. The [Retry Storms lab](retry-storm.md) covers the
other half of the story: RPC clients whose retries multiply load on a server.

## The model

Messages arrive on one partition as a Poisson process at rate \( \lambda \) (default 5 per second) for
300 simulated seconds. Each carries one of 8 keys (A to H), chosen at random, and a per-key sequence
number. Every attempt to process a message is one call to a downstream dependency that takes
\( p = 0.1 \) s, so one consumer can handle \( 1/p = 10 \) messages per second and runs at
\( \rho = \lambda p = 50\% \) utilization when nothing fails.

Three kinds of failure can be switched on:

| Failure | Which calls fail | Real-world example |
|---|---|---|
| Poison message | Every call for that message, forever | A payload that triggers a bug, a reference to a deleted entity |
| Transient failure | Each call independently with probability \( q \) | A timeout, a 503, a lost connection |
| Dependency outage | Every call made between the outage start and end | The payment provider or database is down |

Each message gets at most four attempts: the first try and three retries. The retry delays are 1 s,
10 s and 60 s of simulated time. They stand in for the common 1 minute / 10 minute / 1 hour tiers,
scaled down so a run fits on screen. After the fourth failure the message goes to the **dead-letter
queue (DLQ)**. The total retry schedule is therefore

$$
D = d_1 + d_2 + d_3 = 1 + 10 + 60 = 71 \text{ s}
$$

A message whose dependency is down for longer than \( D \) cannot succeed by retrying alone.

### The four strategies

| Strategy | On a failure | Cost |
|---|---|---|
| **Retry in place** | The consumer sleeps \( d_n \) and calls again; the partition waits | A poison message blocks the partition for \( D \) = 71 s |
| **Retry topics + DLQ** | Publish the message to the next retry topic (`retry-1s`, `retry-10s`, `retry-60s`) and move on; each topic has its own consumer that waits until the head message is due | Later messages for the same key overtake the failed one |
| **Retry topics + circuit breaker** | As above, but every consumer pauses while a breaker is open | Lag builds during an outage; a few messages that failed before it opened are still reordered |
| **Retry topics + park the key** | As retry topics, and the failed key is *parked*: later messages for that key go to a holding area without calling the dependency, and are replayed in order once the failed message succeeds or is dead-lettered | Extra latency for the one key; per-key state in the consumer |

The retry-topic consumers use the property that makes the pattern cheap: every message in one tier
has the same delay, so the tier is already in due-time order and its consumer only looks at the head.
This is what Spring for Apache Kafka does: "the retry topic consumer then checks the timestamp and if
it's not due it pauses the consumption for that topic's partition"
([Spring Kafka](https://docs.spring.io/spring-kafka/reference/retrytopic/how-the-pattern-works.html)).

**The breaker** looks at the last 20 calls from all consumers. Once it has seen 20 calls, and at least
half of the last 20 failed, it opens: every consumer stops calling the dependency. After 5 s it lets one probe
through. A successful probe closes it; a failed probe reopens it. A failed probe is treated as a
dependency failure, not a message failure, so the probed message keeps its place and its attempt count.
The exception is a poison message, whose failure says nothing about the dependency: it is charged an
attempt as usual, so it cannot sit at the head of a lane failing every probe and hold the breaker open.

**Order violations** are counted per key. A violation is a message that succeeds while an earlier
message with the same key is still unfinished (waiting in a retry tier, parked, or not yet processed).
A message that is dead-lettered and then skipped is a gap, not a reordering, and is not counted.

### Lag and latency

Lag is the number of messages that have arrived on the main partition but have not been consumed,
and its age is how long the oldest of them has waited. While a consumer is blocked, lag grows at the
arrival rate:

$$
\text{lag after a block of } T \text{ seconds} \approx \lambda T
$$

A poison message retried in place blocks for \( T = D = 71 \) s, so at 5 messages per second the lag
reaches about 355 messages, and every one of them waits up to 71 s. After the block ends, the backlog
drains at the spare rate \( 1/p - \lambda = 5 \) messages per second, so it takes another 71 s to
catch up. End-to-end latency is measured from arrival to successful processing; dead-lettered
messages are excluded from the percentiles and counted separately.

## The lab

The five lanes are the main partition (head on the right), the three retry tiers (a message moves
right as its delay elapses and waits at the right end until its consumer is free), and the parked
keys. The box at the end of each lane is its consumer: a solid outline means it is calling the
dependency, and a dashed red outline means it is sleeping or paused. The chart at the bottom plots main
partition lag, with the outage shaded. The table under the animation runs all four strategies to
completion on the same messages.

<div class="sd-lab" id="lab-message-retries"></div>

## Things to try

1. **One poison message.** Click *Preset: one poison message* and play *Retry in place*. At
   t ≈ 20 s the poison message reaches the head and the consumer sleeps 1 s, then 10 s, then 60 s.
   Lag climbs to about 360 messages and its age to 71 s, and the p99 latency of the whole stream is
   about 69 s, all because of one bad message. It has zero order violations. The table shows the other
   strategies with a maximum lag of about 6 messages.
2. **The price of not blocking.** In the same preset, switch the animation to *Retry topics + DLQ*.
   The poison message moves through the tiers while the partition keeps flowing, but about 40 later
   messages for the poison message's key succeed while it is still retrying: 40 order violations, all
   on one key. If those messages were `OrderPlaced` and `OrderCancelled`, the state is now wrong.
3. **Park the key.** Switch to *Retry topics + park the key*. The poison key's later messages pile up
   in the parked lane for 71 s, then drain in order when the poison message is dead-lettered. Order
   violations are zero, the other seven keys are untouched (the main partition lag stays small), and
   the cost is a p99 of about 42 s that falls only on the parked key's messages.
4. **Classify your errors.** Tick *Send permanent errors straight to the DLQ*. The poison message is
   dead-lettered on its first failure, and even retry in place shows no lag spike. Retrying an error
   that can never succeed is pure waste; the hard part in practice is knowing which errors are
   permanent.
5. **An outage longer than the retry schedule.** Click *Preset: 90 s outage* (60 s to 150 s).
   *Retry topics + DLQ* dead-letters about 90 messages: every message that failed in the first
   \( 90 - 71 = 19 \) s of the outage used up all four attempts while the dependency was still down.
   None of those messages was broken. The dependency also received about 1.9 calls per message instead
   of 1.
6. **Let the log be the buffer.** In the same preset, watch *Retry topics + circuit breaker*. After
   about 10 failures the breaker opens, every consumer pauses, and one probe goes out every 5 s. Lag
   climbs to about 480 messages while the outage lasts, then drains. Nothing is dead-lettered and the
   dependency gets about 1.02 calls per message. The messages are late, not lost. The handful of order
   violations come from the messages that failed before the breaker opened.
7. **Parking as a per-key breaker.** In the outage preset, look at the park strategy in the table.
   Within a second or two every key is parked behind its first failed message, so the consumer stops
   calling the dependency for new messages. It dead-letters only those first messages (about one per
   key), keeps per-key order, and makes few extra calls. It behaves like a breaker that trips per key.
   The price is latency: each key waits out its head message's full retry schedule, and the held
   messages' first replays still meet the outage, so p99 is about 140 s against the breaker's 91 s.
8. **A flaky dependency.** Click *Preset: flaky dependency* (10% of calls fail at random). Retry in
   place falls behind and does not catch up until arrivals stop. Each failure puts the consumer to
   sleep, so the expected time per message is about
   \( 0.11 + 0.1 \times 1 + 0.01 \times 10 + 0.001 \times 60 \approx 0.37 \) s (calls plus sleeps),
   against 0.2 s between arrivals: an effective utilization of \( 5 \times 0.37 \approx 1.85 \). Lag
   reaches about 700 messages and 209 s. Retry topics keep the lag at about 6 messages and p99 at
   1.5 s, but produce about 190 order violations across all keys. Parking keeps order with a p99 of
   about 14 s. Now set *Transient failures* to 3%: retry in place keeps up again (utilization about
   0.72), but its p99 is still about 13 s, because every message behind a sleeping consumer waits.

## What to notice

- **Retrying in place trades availability for order.** It is correct for strict per-partition
  ordering, and it is the default in many consumer loops. But one poison message stalls every key on
  the partition for the whole retry schedule. In Kafka a long sleep can also exceed
  `max.poll.interval.ms`, so the consumer is evicted from the group and the partition rebalances
  ([Consumer groups, offsets and rebalancing](../building-blocks/messaging.md#consumer-groups-offsets-and-rebalancing)).
  Uber's write-up on retry topics names the same problem: without them, "the batches with these bad
  messages would be blocked" ([Uber Engineering](https://www.uber.com/blog/reliable-reprocessing/)).
- **Retry topics trade order for availability.** Spring Kafka's documentation says it plainly: "By
  using this strategy you lose Kafka's ordering guarantees for that topic"
  ([Spring Kafka](https://docs.spring.io/spring-kafka/reference/retrytopic/how-the-pattern-works.html)).
  That is fine for independent events (send an email) and wrong for state transitions.
- **Parking the key is the middle ground.** Block only the key that failed. The cost is per-key state
  in the consumer (which keys are parked, and the held messages, which must survive a restart) and
  extra latency for that key.
- **Message failures and dependency failures need different handling.** A retry schedule is sized for
  individual bad messages. An outage longer than the schedule turns healthy messages into dead letters
  that someone must redrive by hand. A breaker across all consumers detects the dependency-wide
  failure rate and stops consuming, so the log absorbs the outage as lag.
- **Every retry is a call to a struggling dependency.** The calls-per-message column is the
  amplification factor. Under an outage, retry tiers call the dependency up to four times per message
  at the worst moment; the breaker and parking keep it close to one. See
  [retry amplification and retry budgets](../patterns/resilience.md#retry-amplification-and-retry-budgets).
- **Lag is the right alarm, and DLQ depth is the second.** Lag in seconds tells you users are waiting.
  A DLQ that grows during an outage tells you the retry path is misclassifying a dependency failure as
  message failures.

The model is deliberately small: one partition, one consumer per lane, a dependency with no capacity
limit, no rebalances and no consumer crashes. Real retry consumers also add jitter to the tier delays,
and a parked key's held messages must be stored durably (a compacted topic or a table), which this lab
does not model.

## Check yourself

??? question "A poison message sits at the head of a partition and the consumer retries it in place with delays of 1 min, 10 min and 1 h. Arrivals are 200 messages per second on that partition. How large is the lag when it is finally dead-lettered, and how long does it take to catch up if the consumer can do 300 messages per second?"
    The block lasts 71 minutes = 4,260 s, so lag ≈ 200 × 4,260 ≈ 852,000 messages. The spare capacity is
    300 − 200 = 100 messages per second, so draining takes about 8,520 s, roughly 2.4 hours. One bad
    message costs more than 3.5 hours of delay for every key on the partition.

??? question "Why does each retry delay get its own topic instead of one retry topic where each message carries its own due time?"
    With one delay per topic, messages are appended in due-time order, so the consumer only checks the
    head: if it is not due, nothing behind it is, and the consumer pauses the partition until then. With
    mixed delays, a 10-minute message at the head would hold up a 1-second message behind it, or the
    consumer would have to scan and re-order, which a log does not support cheaply.

??? question "Your retry schedule gives up after 71 minutes, and a dependency outage lasts 2 hours. What happens with plain retry topics, and what should the consumer have done?"
    Every message that failed during the first 49 minutes of the outage (2 h − 71 min) runs out of
    attempts while the dependency is still down and lands in the DLQ, though nothing is wrong with it.
    Later ones may also be dead-lettered if their last attempt falls inside the outage. The consumer
    should detect the dependency-wide failure rate with a circuit breaker, pause consumption (main and
    retry topics), probe periodically and resume when the dependency recovers. The log holds the
    backlog as lag, and no one has to redrive anything.

??? question "How does parking a key preserve order, and what does it cost?"
    When a message for key K fails, K is marked parked. Every later message for K is diverted to a
    holding area without being processed. When the failed message succeeds or is dead-lettered, the
    held messages are replayed in order before K is unparked. Other keys are never blocked. The costs are
    extra latency for K's messages, consumer state that must be durable (the parked set and the held
    messages), and the decision about what to do with the held messages if the head message is
    dead-lettered (replay them, or hold them too for a human).

??? question "Retry in place shows zero order violations even when it dead-letters a message. Is order really preserved?"
    Per-key *processing order* is preserved: nothing for a key runs while an earlier message for that
    key is unfinished. But the dead-lettered message was skipped, so the consumer applied later events
    without it. For state machines that is still a correctness problem; it is a gap rather than a
    reordering. Whether to skip or halt after a dead letter is a business decision: payments usually
    halt, analytics usually skips.

## Related

- [Messaging: poison messages and dead-letter queues](../building-blocks/messaging.md#poison-messages-and-dead-letter-queues)
  and [retry queues and delayed delivery](../building-blocks/messaging.md#retry-queues-and-delayed-delivery):
  the theory behind this lab, including queue-native delays in SQS, Pub/Sub and RabbitMQ.
- [Messaging: backpressure and consumer lag](../building-blocks/messaging.md#backpressure-and-consumer-lag).
- [Resilience patterns: circuit breakers](../patterns/resilience.md#circuit-breakers) and
  [retries with exponential backoff and jitter](../patterns/resilience.md#retries-with-exponential-backoff-and-jitter).
- [Retry Storms & Circuit Breakers lab](retry-storm.md): the RPC side, where retries amplify load on a server.
- [Queueing & Latency lab](queueing.md): why a backlog drains slowly when utilization is high.
- [Distributed Message Queue case study](../case-studies/distributed-message-queue.md): how the log itself works.
