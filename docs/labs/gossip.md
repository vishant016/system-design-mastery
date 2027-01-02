# Gossip Dissemination & Failure Detection

!!! abstract "In one minute"
    Gossip protocols spread information the way rumors spread: every round, each node talks to a few random
    peers. Nobody coordinates, no node is special, and the number of rounds until *everyone* knows grows with
    the **logarithm** of the cluster size. That is why Cassandra, Consul and many other systems use gossip
    for membership and cluster state. The same protocols have to decide when a silent node is **dead**, which
    is a trade-off between detecting crashes quickly and wrongly suspecting live nodes. This lab lets you
    measure both: rounds and messages for push, pull and push-pull gossip, and detection time against false
    suspicions for a fixed timeout, a phi accrual detector, and SWIM's indirect probing.

## How it works

**Dissemination.** In *push* gossip, a node that has the rumor sends it to *f* random peers each round. In
*pull*, every node asks *f* random peers for anything new. In *push-pull*, the two sides exchange in both
directions. Demers et al. analyzed these styles in [*Epidemic algorithms for replicated database
maintenance*](https://doi.org/10.1145/41840.41841) (PODC 1987). Push is fast while few nodes know the rumor but
slow at the end: once most nodes are informed, a push usually hits a node that already knows, and the fraction
still uninformed only shrinks by a constant factor per round. Pull is the mirror image. Each uninformed node
asks a peer, and the peer is almost certainly informed, so near the end the uninformed fraction roughly
*squares* every round. A classic estimate for push with fanout 1 is about \( \log_2 N + \ln N \) rounds;
push-pull finishes in about \( \log_2 N \) or less.

**Heartbeat failure detection.** A monitored process sends a heartbeat every 100 ms. A **fixed timeout**
suspects it when no heartbeat has arrived for *T* ms. A **phi accrual** detector, from Hayashibara et al., [*The
φ accrual failure detector*](https://doi.org/10.1109/RELDIS.2004.1353004) (SRDS 2004), instead learns the
distribution of inter-arrival times (here: mean and standard deviation of the last 100 gaps, modeled as a
normal distribution) and reports a suspicion level

$$
\varphi(t) = -\log_{10} P(\text{next heartbeat arrives later than } t)
$$

so \( \varphi = 8 \) means "if the process were alive, a gap this long would happen with probability
\( 10^{-8} \)". Applications pick a threshold on \( \varphi \) rather than on milliseconds, and the effective
timeout stretches or shrinks with the network.

**SWIM** ([Das, Gupta and Motivala, 2002](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf))
replaces all-to-all heartbeats with probing. Every protocol period, a member pings one target. If the ping or its
ack is lost, it asks *k* other members to ping the target on its behalf (`ping-req`) and relay the ack. A live
target is falsely suspected only if the direct probe *and* all *k* indirect probes fail.

## How to use

**Part A.** Choose *N*, fanout and message loss, pick a gossip style and press *Play* (or *Next round*). On the
ring, node 0 (larger dot) starts with the rumor; lines show this round's successful transfers. The chart runs
all three styles with the same settings and seed so you can compare their curves. **Part B** simulates one hour
of heartbeats over a link with the chosen jitter (an exponentially distributed extra delay with that mean) and
loss, plus 200 crashes at random times. It reports false suspicions per hour while the process is alive and the
mean time to suspect a crash. The lower chart sweeps timeouts from 150 to 2,000 ms and phi thresholds from 1 to
16. **Part C** simulates 20,000 SWIM probe periods for each *k* from 0 to 5. Defaults use seeds 11 (Part A) and
5 (Part B).

## The lab

<div class="sd-lab" id="lab-gossip"></div>

## Experiments

1. **Three shapes of spreading.** With the defaults (N = 200, fanout 1, no loss), push needs 15 rounds, pull 10
   and push-pull 7, against \( \log_2 200 \approx 7.6 \) and \( \log_2 N + \ln N \approx 12.9 \). Look at the
   chart: push and pull both start slowly, but push crawls through a long tail (the last 2% of nodes take three rounds)
   while pull's curve snaps shut at the end. Push sends the fewest messages here (about 7 per node) because
   only informed nodes send. In pull and push-pull every node contacts peers every round, because it cannot
   know what it is missing.
2. **Logarithmic scaling.** Set N to 50 and note the push rounds (9), then set N to 500 (15). Ten times more
   nodes cost about 6 more rounds, close to \( \log_2 10 + \ln 10 \approx 5.6 \). Push-pull goes from 7 to 9.
   Single runs are noisy; press *Reseed* a few times and watch the numbers move by a round or two around the
   same trend.
3. **Fanout buys rounds, not messages.** At N = 200, raise the fanout to 3. Push drops from 15 to 6 rounds while
   its total messages stay about the same (about 1,200 against 1,450), because the rumor still needs to reach
   each node and the waste is in duplicate deliveries. Pull and push-pull also finish sooner (5 and 4 rounds),
   but they now send about 3,900 and 4,800 messages, since every node contacts more peers every round.
4. **Loss hurts pull the most.** Back at fanout 1, set message loss to 20%: push goes to 17 rounds, push-pull to
   10, and pull to 21. Pull needs *two* messages to succeed (the request and the reply), so loss compounds. At 50%
   loss, pull needs 42 rounds. Gossip still converges every time: redundancy, not reliable delivery, carries
   the rumor.
5. **Fixed timeout vs phi on a steady link.** In Part B with the defaults (jitter 20 ms, loss 1%), a 300 ms timeout
   gives about 1 false suspicion per hour and suspects a crash after 273 ms on average; phi with threshold 8 gives
   about 26 per hour at 227 ms. In the trade-off chart the two curves nearly coincide: on one stable link, the
   phi threshold is just another knob along the same curve. Move either slider and watch its ringed point slide
   along the curve: faster detection always costs more false suspicions.
6. **Phi adapts; a fixed timeout does not.** Set jitter to 0 and loss to 0: the 300 ms timeout still waits about
   253 ms to suspect a crash, while phi at the same threshold of 8 suspects in about 105 ms with no false
   suspicions, because it has learned how regular the heartbeats are. Now set jitter to 100 ms and loss to 1%:
   the fixed timeout produces about 350 false suspicions per hour, while phi at threshold 8 produces about 1 and
   simply takes longer (about 550 ms) to decide. One phi threshold works across very different networks; a fixed
   timeout must be retuned for each.
7. **Where the normal model breaks.** Set jitter back to 20 ms, loss to 10% and the fixed timeout to 500 ms. Phi
   at threshold 8 now produces about 94 false suspicions per hour, and even threshold 16 about 16, while the plain
   500 ms timeout produces about 3. Lost heartbeats make the gaps bimodal (100 ms or 200 ms), which a normal distribution fits badly in the
   tail. Production detectors add an acceptable pause or use a different distribution for this reason. Phi
   is a model, and its threshold is only as meaningful as the model's fit.
8. **SWIM's indirect probes.** In Part C with 10% loss, a direct ping alone (k = 0) falsely suspects a live member
   in about 19% of probe periods. With k = 3 helpers it drops to about 0.7%, roughly 27 times fewer, at a cost of
   12 extra messages only in the periods when the direct probe fails. At 1% loss, k = 3 brings the rate to
   effectively zero. A crashed member fails every path, so indirect probing does not slow detection.

## What this teaches

- **Gossip is how you scale "everyone eventually knows".** Rounds grow like \( \log N \) and per-node work is
  constant per round, so a 10,000-node cluster converges in a few dozen rounds. The price is redundancy (many
  duplicate messages) and only probabilistic, eventual delivery.
- **Push-pull is the default for a reason.** It combines push's fast start with pull's fast finish, and it
  tolerates loss best. Production systems gossip continuously and piggyback many updates on each exchange, so
  per-message cost is amortized.
- **Every failure detector trades speed for accuracy.** You cannot have both instant detection and zero false
  positives on an asynchronous network. Decide which mistake is cheaper: a false suspicion that triggers a
  failover or rebalancing, or a slow detection that extends an outage.
- **Adaptive detectors reduce tuning, not physics.** Phi accrual tracks the link, so one threshold works across
  quiet and noisy networks, but it is only as good as its distribution model. Cassandra and Akka both use
  accrual detectors with extra safeguards.
- **Ask a second opinion before declaring death.** SWIM's ping-req, and its suspicion subprotocol (a suspected
  member can refute the suspicion before being declared dead), cut false positives caused by one bad link or a
  lost packet. HashiCorp's memberlist, used by Consul and Nomad, builds on this design.

Related pages:

- [Failure modes](../distributed/failure-modes.md): partial failures, gray failures and failure detection.
- [Cassandra](../papers/cassandra.md) and [Dynamo](../papers/dynamo.md): gossip-based membership and accrual failure detection in production.
- [Consensus](../distributed/consensus.md): why consensus protocols need failure detection, and why it can never be perfect.
- [Raft lab](raft.md): election timeouts, a fixed-timeout failure detector with the same trade-off.
- [Service discovery and gateways](../building-blocks/gateway-discovery.md): where membership information is consumed.

## Check yourself

??? question "Why does push gossip slow down at the end while pull speeds up?"
    Near the end, almost every node is informed. A push from an informed node usually hits another informed node
    and is wasted, so the uninformed fraction only shrinks by a constant factor per round. With pull, each
    uninformed node asks a random peer, which is almost surely informed, so an uninformed node stays uninformed
    only if its request happens to hit another uninformed node. The probability of that is the uninformed fraction
    itself, which is why the fraction roughly squares each round.

??? question "Your cluster grows from 100 to 10,000 nodes. Roughly how many more gossip rounds does a membership change take to reach everyone?"
    About \( \log_2 100 \approx 6.6 \) more rounds for push-pull (and about 11 more for push with fanout 1, adding
    \( \ln 100 \approx 4.6 \)), not 100 times more. At a 1-second gossip interval, that is seconds. What grows
    linearly is the size of the membership state each exchange carries, which is why large deployments send
    digests or deltas.

??? question "A phi accrual detector with threshold 8 keeps flapping on a link that drops 10% of heartbeats. Why, and what would you change?"
    The detector models inter-arrival times as roughly normal, but with loss the gaps are bimodal: usually one
    interval, sometimes two or three. A normal fit underestimates that tail, so phi climbs past 8 on ordinary
    double gaps. Options: add an acceptable heartbeat pause on top of the model, use a distribution that fits
    better (Cassandra's implementation uses an exponential model), raise the threshold, send heartbeats over a less
    lossy path, or require confirmation from other members before acting, as SWIM does.

??? question "With 10% packet loss, how much does SWIM with k = 3 reduce false suspicions, and what does it cost?"
    A direct probe fails if the ping or the ack is lost: \( 1 - 0.9^2 = 19\% \). Each indirect path needs four
    messages, so it fails with probability \( 1 - 0.9^4 \approx 34\% \). All three must fail too:
    \( 0.19 \times 0.34^3 \approx 0.77\% \), about 25 times fewer. The extra cost is up to 12 messages, and only in
    the periods where the direct probe failed, so it is small on average.

??? question "Why can't a failure detector be both perfectly fast and perfectly accurate?"
    In an asynchronous network, a crashed process and a slow one (or one behind a slow or lossy link) look the same
    from outside: no message arrives. Any finite timeout will sometimes fire on a live but slow process, and any
    rule that never fires wrongly must wait forever. Practical detectors choose a point on that curve and let
    higher layers (leases, fencing tokens, quorums) stay safe when the detector is wrong.
