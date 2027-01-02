# Two-Phase Commit vs Sagas

!!! abstract "In one minute"
    One order touches three services: Inventory reserves the item, Payment authorizes the card and Shipping
    creates the shipment. Either all three happen or none do. **Two-phase commit (2PC)** gets that from a
    coordinator that collects a vote from every participant and then broadcasts one decision. It is atomic
    and isolated, but a participant that has voted YES must hold its locks until it learns the decision,
    so a coordinator crash at the wrong moment **blocks** everyone. An **orchestrated saga** commits each
    step locally and undoes completed steps with compensating actions when a later step fails. It never
    blocks on a crashed node, but other users see the intermediate states, and the compensations must be
    retried until they succeed. This lab replays both, message by message, under the failures that matter.

## The model

Every message takes a fixed one-way latency \( L \) (20 ms by default). Crashed nodes come back after a
fixed downtime \( D \) (3 s by default). Log writes are instantaneous, and a crash loses everything except
what was written to the node's durable log. The simulation is deterministic, so each failure scenario
always produces the same trace; the sequence diagram replays it one row at a time.

### Mode A: two-phase commit

The protocol follows [the site's description](../distributed/distributed-transactions.md#two-phase-commit-2pc),
with the *presumed abort* optimization from IBM's R\* system:

1. The coordinator sends `PREPARE` to Inventory, Payment and Shipping.
2. A participant that can commit takes its locks, force-writes a `PREPARED` record and votes `YES`. From
   then on it may not decide alone: it is **in doubt**. A participant may vote `NO` and abort on its own,
   because it has not promised anything yet.
3. If all three vote `YES`, the coordinator force-writes `COMMIT` to its log. That write is the **commit
   point**. It then sends `COMMIT` to everyone. If any vote is `NO`, or a vote has not arrived within the
   *vote timeout*, it sends `ABORT`. Under presumed abort, nothing about the transaction is logged before
   a `COMMIT` record, and an abort needs no forced log record: a coordinator that restarts and finds no
   record of the transaction answers any participant's query with "abort".
4. Participants apply the decision, release their locks and acknowledge. The coordinator resends the
   decision every 500 ms to anyone who has not acknowledged, and an in-doubt participant asks the
   coordinator for the outcome every 500 ms. When all three have acknowledged, the coordinator writes
   `END` and forgets the transaction. (A presumed-abort coordinator could skip the acknowledgements for
   an abort; this model collects them in both cases to keep the traces comparable.)

**Lock hold time.** In this model a participant takes its locks when `PREPARE` arrives and releases them
when the decision arrives, so on the happy path

$$
T_{\text{lock}} = \underbrace{L}_{\text{vote}} + \underbrace{L}_{\text{decision}} = 2L
$$

A real database takes the locks earlier, while it executes the transaction's statements, so real hold
times also include the execution time and the `PREPARE` leg. If the coordinator crashes after the votes
and before the participants hear the decision, every participant stays in doubt for the whole outage:

$$
T_{\text{lock}} \approx 2L + D
$$

A row that every order touches supports at most \( 1 / T_{\text{lock}} \) conflicting transactions per
second. At \( T_{\text{lock}} = 40 \) ms that is 25 per second; during a 3 s coordinator outage it is zero.
The lane on the right shows one such competing order, which tries to update the same stock row 50 ms in.

**Atomicity** holds when no participant has committed while another has aborted. The lab checks this at
every step, and the Node test that ships with it checks every scenario under several parameter settings.

### Mode B: orchestrated saga

The saga follows the [orchestration pattern](../distributed/distributed-transactions.md#orchestration-versus-choreography):

| Step | Forward local transaction | Compensation |
|---|---|---|
| T1 | Inventory: reserve the item (stock 10 → 9) | C1: release it (9 → 10) |
| T2 | Payment: authorize $49.99 | C2: void the authorization |
| T3 | Shipping: create the shipment (the pivot: once it succeeds, the order is done) | none |

The orchestrator logs each step's result durably before acting on it. If step \( k \) fails, it runs
\( C_{k-1}, \ldots, C_1 \) in reverse order. A compensation can fail transiently (the *Failed compensation
attempts* slider makes the first one fail that many times); the orchestrator retries it with exponential
backoff, \( 200 \cdot 2^{n-1} \) ms before retry \( n \), so \( k \) failed attempts add

$$
\sum_{n=1}^{k} \left(2L + 200 \cdot 2^{n-1}\right) = 2kL + 200\,(2^k - 1) \ \text{ms}
$$

to the saga's duration. Each local commit is visible at once, so the *Other clients* lane reads it: the
product page shows 9 in stock, the customer's bank app shows a pending charge. If that step is later
compensated, the earlier read was a **dirty read** of a state that never became final. There are no locks
across services, so nothing ever blocks.

## The lab

<div class="sd-lab" id="lab-two-phase-commit"></div>

## Things to try

1. **The happy path.** With *Two-phase commit* and *No failure*, press *Play* (or *Step*). Thirteen
   messages later (one of them the competing order's), all three participants have committed. Each held
   its locks for 40 ms, and the competing order waited 10 ms. Set *One-way latency* to 80 ms, as across regions: the locks are now held for
   160 ms, and a hot row can take at most about 6 conflicting orders per second.
2. **A NO vote.** Choose *Payment votes NO*. Payment aborts on its own at once; the coordinator sends
   `ABORT`, and Inventory and Shipping roll back after holding their locks for 40 ms. One veto is enough:
   atomic commit needs unanimity, unlike consensus, which needs a majority.
3. **The blocking problem.** Choose *Coordinator crashes after the votes, before logging a decision*. All
   three participants are prepared and in doubt. Their `QUERY` messages go nowhere, and the competing order
   waits 3,010 ms for a stock row. When the coordinator restarts, it finds no record of the transaction,
   so it answers the next `QUERY` with `ABORT`: presumed abort. Drag *Crash downtime* to 10 s: the locks
   are held for 10 s. Asking each other (the *cooperative termination* protocol) would not help here: it
   resolves a participant only when another participant has already received the decision or has not
   voted yet, and here all three are prepared and none knows the outcome.
4. **Same symptoms, opposite outcome.** Choose *Coordinator crashes after logging COMMIT, before sending
   it*. The participants see exactly what they saw in experiment 3, but this time the coordinator's log
   holds `COMMIT`, and recovery commits everywhere. Because a participant cannot tell these two cases
   apart, it cannot safely decide either way. That is why 2PC blocks.
5. **A participant crashes after voting YES.** Choose *Shipping crashes after voting YES*. Inventory and
   Payment commit at 60 ms. Shipping's `COMMIT` messages are lost while it is down; it restarts at about
   3 s, finds its `PREPARED` record, asks the coordinator and commits. For 3 s, two participants have
   committed and one is prepared, which is not a violation: the prepared one has promised to commit.
6. **A participant crashes before voting.** Choose *Shipping crashes before voting*. The coordinator's
   vote timeout fires at 200 ms and it aborts. Shipping restarts, finds no `PREPARED` record, and aborts
   on its own, which is safe because it never voted. Now choose *No failure*, set latency to 30 ms and
   *Vote timeout* to 50 ms: the votes need 60 ms to arrive, so every transaction aborts. A vote timeout
   below the round trip is a silent 100% failure rate.
7. **Lost messages.** *Payment's YES vote is lost* ends in an abort at the vote timeout, with every
   participant in doubt for 200 ms. *COMMIT to Shipping is lost* still commits: Shipping stays in doubt for
   540 ms, until the coordinator's resend (or its own query) reaches it. Retries and durable logs turn a
   lost message into latency, not inconsistency.
8. **A saga compensates.** Switch *Protocol* to *Orchestrated saga* and choose *Shipping step fails*. T1
   and T2 commit locally, and other users read both intermediate states. T3 fails, so the orchestrator
   voids the authorization (C2), which fails twice and succeeds on the third attempt after 200 ms and
   400 ms of backoff, then releases the stock (C1). The saga ends fully compensated at 880 ms, no lock was
   ever held across services, and the stats show 2 dirty reads. Set *Failed compensation attempts* to 0:
   it ends at 200 ms.
9. **The orchestrator crashes.** Choose *Orchestrator crashes after step 2*. Unlike 2PC, nothing is locked
   during the 3 s outage, but the order is visibly half done: stock reserved, card authorized, no shipment.
   On restart the orchestrator reads its saga log and resumes at T3. Durable saga state (a workflow engine,
   or a saga table in the orchestrator's database) is what makes this work.

## What to notice

- **2PC's cost is waiting.** Every failure in Mode A is eventually resolved correctly, because decisions
  are durable and messages are retried. The price is how long locks are held while the outcome is
  unknown. Production systems remove the blocking by replicating the coordinator and each participant with
  consensus (2PC over Paxos or Raft groups, as in [Spanner and CockroachDB](../distributed/distributed-transactions.md#making-2pc-non-blocking-consensus-replicated-participants)),
  not by switching to three-phase commit.
- **Sagas' cost is visibility.** A saga never blocks on a crashed service, but it gives up isolation:
  customers saw a charge that was voided and a stock level that was restored. Semantic locks (a `PENDING`
  status) and putting risky steps last are the usual countermeasures; see
  [isolation anomalies and countermeasures](../distributed/distributed-transactions.md#isolation-anomalies-and-countermeasures).
- **Compensations are business actions.** Voiding an authorization is not an un-charge; it is a new
  action that can itself fail, so it must be idempotent and retried until it succeeds, with an alert if it
  keeps failing ([compensations are not rollbacks](../distributed/distributed-transactions.md#compensations-are-not-rollbacks)).
- **Timeouts are decisions.** The vote timeout decides how quickly 2PC gives up, and a value below one
  round trip aborts everything. The retry interval decides how long a lost message costs.
- **Pick per workflow.** Inside one database cluster that already runs consensus, 2PC is cheap and gives
  you isolation. Across services you do not control, with minutes-long steps or third-party APIs, a saga
  is usually the only option. See [2PC versus sagas](../distributed/distributed-transactions.md#2pc-versus-sagas).

## Check yourself

??? question "Why can't an in-doubt participant just abort after a timeout?"
    It voted YES, and the coordinator may already have logged COMMIT and told other participants, who
    may have committed. Aborting on its own could produce exactly the mixed outcome 2PC exists to
    prevent. Before voting YES it may abort freely; after voting YES it must wait for the decision.

??? question "What is the commit point in 2PC, and why does it matter for recovery?"
    The coordinator's forced write of the COMMIT record. Before it, the transaction can still abort (and
    under presumed abort, a coordinator that restarts without a decision record aborts). After it, the
    transaction is committed, even if no participant has heard yet, and recovery must deliver COMMIT to
    everyone.

??? question "A participant voted YES and then crashed. Others have committed. Is atomicity violated?"
    No. Its PREPARED record is durable, so on restart it is still in doubt, asks the coordinator, learns
    COMMIT and commits. Atomicity is about the final outcome: all participants apply the same decision
    eventually.

??? question "With 20 ms one-way latency, how many conflicting orders per second can one hot stock row take under 2PC, and what happens during a 3 s coordinator outage?"
    The row is locked for about \( 2L = 40 \) ms per transaction in this model, so at most about 25
    conflicting transactions per second. During the outage it is locked for the full 3 s, so the
    throughput on that row is zero and the waiting orders pile up behind the lock.

??? question "Why does a saga need a durable log in the orchestrator?"
    Without it, an orchestrator crash would forget which steps had completed, so it could neither resume
    the forward path nor compensate. With it, the orchestrator restarts, reads the last recorded step and
    continues. That is what workflow engines such as Temporal or AWS Step Functions persist for you.

??? question "The refund API times out during a compensation. What should the orchestrator do?"
    Retry with backoff, using an idempotency key so that a retry of a refund that actually succeeded does
    not refund twice. If it keeps failing, park the saga in a "compensation failed" state and alert a
    human. It must not mark the saga compensated until the refund is confirmed.

## Related

- [Distributed transactions](../distributed/distributed-transactions.md): [the atomicity problem](../distributed/distributed-transactions.md#the-atomicity-problem), [2PC](../distributed/distributed-transactions.md#two-phase-commit-2pc), [3PC and why it is rare](../distributed/distributed-transactions.md#three-phase-commit-3pc-and-why-you-rarely-see-it), [sagas](../distributed/distributed-transactions.md#sagas), [TCC](../distributed/distributed-transactions.md#tcc-try-confirmcancel) and [idempotency keys](../distributed/distributed-transactions.md#idempotency-keys).
- [Consensus](../distributed/consensus.md): how a replicated coordinator avoids the blocking problem.
- [Raft lab](raft.md): the consensus protocol that makes a coordinator's decision log highly available.
- [Retry storms lab](retry-storm.md): why compensation retries need backoff and a budget.
- References: [Transaction Management in the R\* Distributed Database Management System (Mohan, Lindsay and Obermarck, 1986), which introduced presumed abort](https://dl.acm.org/doi/10.1145/7239.7266),
  [Sagas (Garcia-Molina and Salem, 1987)](https://dl.acm.org/doi/10.1145/38713.38742),
  [Consensus on Transaction Commit (Gray and Lamport, 2006)](https://lamport.azurewebsites.net/video/consensus-on-transaction-commit.pdf),
  [PostgreSQL `PREPARE TRANSACTION`](https://www.postgresql.org/docs/current/sql-prepare-transaction.html) (its warning: a prepared transaction keeps holding its locks),
  [Saga pattern (microservices.io)](https://microservices.io/patterns/data/saga.html),
  [Saga design pattern (Azure Architecture Center)](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga).
