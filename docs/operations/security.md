# Security Architecture

!!! abstract "In one minute"
    Security is an architectural property: it is decided by where you draw trust boundaries, how
    every principal (user, service, device) proves who it is, how every request is authorized,
    where keys live, and how far an attacker can get with one stolen credential. The core ideas are
    **least privilege**, **defense in depth**, **no implicit trust from network location** (zero
    trust), and **small blast radius**. The practical toolkit is threat modeling (STRIDE),
    standard protocols (OAuth 2.0, OIDC, mTLS) instead of home-grown ones, a central
    authorization model, envelope encryption with a KMS, short-lived credentials, signed build
    artifacts, and audit logs. The trade-off is friction and latency versus risk; good designs put
    the friction in the platform so individual teams don't have to choose.

## Why it matters

Security failures are different from availability failures in two ways. They are **adversarial**:
an attacker searches for the one weak path, so average-case reasoning doesn't apply. And they are
often **irreversible**: you can restore a crashed database from backup, but you cannot un-leak
customer data. The cost of a breach (regulatory fines, notification, legal exposure, lost trust)
routinely exceeds the cost of any outage.

Most serious breaches are not exotic cryptographic attacks. They are architectural: an internal
service that trusted any caller on the network, an API that returned objects without checking
ownership, a long-lived cloud key in a repository, a server that would fetch any URL it was given,
a compromised dependency in the build. Each of these is a design decision that could have been
made differently in a design review.

## Core ideas

### Security principles that shape architecture

| Principle | Architectural consequence |
|---|---|
| Least privilege | Each service and person gets only the permissions it needs; scoped, short-lived credentials |
| Defense in depth | Multiple independent controls (edge WAF, authn, authz, encryption, audit), so one failure isn't a breach |
| Zero trust | Authenticate and authorize every request; the network location grants nothing |
| Minimize blast radius | Per-tenant keys, cell isolation, separate accounts/projects per environment |
| Secure by default | Platform defaults are safe (TLS on, deny by default); insecure needs an explicit exception |
| Complete mediation | Every access is checked, every time, at a point the caller cannot bypass |
| Assume breach | Design detection, audit trails and containment as if an attacker is already inside |

### Threat modeling with STRIDE

**Threat modeling** asks four questions: what are we building, what can go wrong, what are we
going to do about it, and did we do a good job? (This framing is widely used; see
[OWASP's threat modeling page](https://owasp.org/www-community/Threat_Modeling).) You draw the data
flow, mark **trust boundaries** (where data crosses from less trusted to more trusted), and
walk each element and flow through **STRIDE**, Microsoft's mnemonic for threat categories
([Microsoft Threat Modeling Tool: threats](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)):

| Threat | Violates | Question to ask | Typical mitigations |
|---|---|---|---|
| **S**poofing | Authentication | Can someone pretend to be a user or service? | Strong authn, MFA, mTLS, signed tokens |
| **T**ampering | Integrity | Can data be modified in transit or at rest? | TLS, signatures, checksums, write-access controls |
| **R**epudiation | Non-repudiation | Can someone deny doing something? | Audit logs with identity, tamper-evident storage |
| **I**nformation disclosure | Confidentiality | Can data leak to the wrong party? | Authz checks, encryption, minimization, redaction |
| **D**enial of service | Availability | Can someone exhaust resources? | Rate limits, quotas, load shedding, DDoS protection |
| **E**levation of privilege | Authorization | Can someone gain rights they shouldn't have? | Least privilege, input validation, sandboxing |

**Example: a document upload and sharing service.**

```mermaid
flowchart LR
    U["User browser"] -->|"HTTPS"| CDN["CDN and WAF"]
    subgraph EDGE["Trust boundary: internet to edge"]
        CDN
    end
    CDN --> GW["API gateway<br/>validates OIDC token"]
    subgraph PROD["Trust boundary: production network"]
        GW --> DOC["Document service"]
        DOC --> AUTHZ["Authorization service<br/>(relationship-based)"]
        DOC --> DB["Metadata DB"]
        DOC --> OBJ["Object storage<br/>encrypted per tenant"]
        DOC --> THUMB["Thumbnail worker<br/>parses untrusted files"]
        DOC --> PREV["Link preview fetcher<br/>fetches user-supplied URLs"]
    end
    OBJ --> KMS["KMS"]
```

| Element | STRIDE threat | Concrete scenario | Mitigation |
|---|---|---|---|
| Upload API | Spoofing | Stolen session token reused from another device | Short-lived tokens, refresh rotation, device binding for sensitive actions |
| Document service | Information disclosure | `GET /docs/123` returns any document by ID (BOLA) | Authorization check on every object access, IDs not guessable is *not* a control |
| Thumbnail worker | Elevation of privilege | Malicious file exploits an image-parsing library | Sandbox (separate low-privilege container, no network, seccomp), patch cadence |
| Link preview fetcher | Information disclosure (SSRF) | User submits `http://169.254.169.254/...` to read cloud credentials | Egress proxy with allowlist, block private ranges after DNS resolution, IMDSv2 |
| Object storage | Tampering / disclosure | Misconfigured public bucket | Block public access at the account level, per-tenant keys, access via signed URLs only |
| Sharing feature | Repudiation | User denies sharing a confidential file externally | Audit log of share events with actor, target, time, client |
| Upload endpoint | Denial of service | 10 GB uploads or millions of tiny requests | Size limits, per-user rate limits and quotas, resumable uploads to object storage directly |

Threat modeling is most valuable at design time and when a trust boundary changes (new external
integration, new tenant type, new data class). Keep the model with the design doc and revisit it in
the [production readiness review](sre.md#production-readiness-reviews-and-launch-checklists).

### Authentication

**Passwords.** Never store passwords, only slow, salted, memory-hard hashes. Fast hashes (SHA-256,
MD5) allow billions of guesses per second on GPUs; slow hashes cut that by many orders of magnitude.
The [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
recommends **Argon2id** (minimum around 19 MiB of memory, 2 iterations, parallelism 1), with
**scrypt** or **bcrypt** (work factor 10 or more; note bcrypt's 72-byte input limit) as
alternatives (it treats bcrypt as a choice for legacy systems), and PBKDF2 with 600,000 or more
HMAC-SHA-256 iterations where FIPS compliance requires it. Tune parameters so a hash takes on the
order of tens to hundreds of milliseconds on your hardware, and plan for login bursts: at 1,000
logins/s and 100 ms of CPU per hash, password verification alone needs about 100 cores. Follow
[NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html) (revision 4, 2025) for policy:
require at least 15 characters when the password is the only factor and at least 8 when it is part of
MFA, check new passwords against breached-password lists, don't impose composition rules, and don't
force periodic rotation without evidence of compromise.

**Multi-factor authentication.** Something you know plus something you have. Factor strength
varies widely: SMS codes are vulnerable to SIM swapping and phishing; TOTP apps resist SIM swaps but
can still be phished by a real-time proxy; push approvals suffer from "MFA fatigue" spam unless they
show a number to match. **Phishing-resistant** factors (security keys, passkeys) are the only ones
that defeat real-time phishing. SP 800-63B-4 requires services at its middle assurance level (AAL2) to
offer a phishing-resistant option, so plan for one even if passwords stay.

**Passkeys and WebAuthn.** With [WebAuthn](https://www.w3.org/TR/webauthn-3/) (Level 3
became a W3C Recommendation in August 2026), the user's device
creates a public/private key pair per site. The server stores only the public key. On login, the
server sends a challenge, and the authenticator signs it after local user verification (biometric
or PIN). The signature is bound to the site's origin by the browser, so a look-alike phishing domain
cannot get a usable signature, and a server breach leaks no reusable secrets. Passkeys are WebAuthn
credentials that can sync across a user's devices ([passkeys.dev](https://passkeys.dev/)). The
design cost is account recovery: if a user loses all devices, your recovery path becomes the
weakest link, so design it carefully.

**Sessions versus tokens.**

| | Server-side session | Self-contained token (JWT) |
|---|---|---|
| What the client holds | Opaque random ID (cookie) | Signed claims (who, scopes, expiry) |
| Validation | Lookup in session store per request | Signature check locally, no lookup |
| Revocation | Delete the session: instant | Hard: valid until expiry unless you add a denylist |
| Scale | Session store on the hot path (cache it) | Stateless; any service can verify with the public key |
| Size | ~32 bytes | Hundreds of bytes to several KB |
| Best for | Browser apps talking to their own backend | Delegated API access across services and organizations |

A common hybrid: browsers use an opaque, `HttpOnly`, `Secure`, `SameSite` session cookie with the
backend-for-frontend; the backend exchanges it for short-lived access tokens when calling internal
APIs.

### OAuth 2.0 and OpenID Connect

**OAuth 2.0** ([RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749)) is a framework for
**delegated authorization**: a user lets a client application access a resource server on their
behalf, with limited scopes, without sharing their password. **OpenID Connect** (OIDC,
[spec](https://openid.net/specs/openid-connect-core-1_0.html)) adds **authentication** on top: an
**ID token** (a JWT) that tells the client who the user is, plus discovery and a userinfo endpoint.
Rule of thumb: OAuth access tokens are for APIs; OIDC ID tokens are for the client to learn the
user's identity. Don't send ID tokens to APIs as access tokens.

**Authorization code flow with PKCE** is the recommended flow for essentially all user-facing
clients, including single-page and mobile apps. PKCE ([RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636))
prevents an attacker who intercepts the authorization code from redeeming it, because redemption
requires a secret (`code_verifier`) that never left the client.

```mermaid
sequenceDiagram
    participant U as User
    participant C as Client app
    participant AS as Authorization server
    participant RS as Resource server (API)
    C->>C: generate code_verifier and code_challenge = SHA256(verifier)
    C->>AS: redirect to /authorize with client_id, scope, state, code_challenge
    AS->>U: login page, MFA, consent
    U->>AS: authenticate and approve
    AS->>C: redirect back with authorization code and state
    C->>C: check state matches
    C->>AS: POST /token with code and code_verifier
    AS->>AS: verify SHA256(verifier) equals stored challenge
    AS->>C: access token, refresh token, ID token (OIDC)
    C->>RS: GET /resource with Bearer access token
    RS->>RS: validate signature, iss, aud, exp, scope
    RS->>C: protected data
```

**Client credentials flow** is for machine-to-machine access with no user: the service
authenticates directly to the token endpoint (ideally with a private-key JWT or mTLS rather than a
shared secret) and receives an access token scoped to its own permissions.

Current best practice, consolidated in the OAuth 2.0 Security Best Current Practice
([RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700)): use authorization code with PKCE;
don't use the implicit flow or the resource owner password credentials flow; use exact redirect URI
matching; keep access tokens short-lived; rotate refresh tokens; and consider sender-constrained
tokens (mTLS-bound tokens per [RFC 8705](https://datatracker.ietf.org/doc/html/rfc8705) or DPoP per
[RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449)) so a stolen token is useless without
the client's key. [OAuth 2.1](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/) folds these
rules into one specification; it was still an Internet-Draft at the end of 2026, so cite RFC 9700 as
the requirement.

### JWT pitfalls

A JWT ([RFC 7519](https://datatracker.ietf.org/doc/html/rfc7519)) is a base64url-encoded header
and payload plus a signature. It is easy to use and easy to misuse. The JWT Best Current Practices
document ([RFC 8725](https://datatracker.ietf.org/doc/html/rfc8725); an
[approved update](https://datatracker.ietf.org/doc/draft-ietf-oauth-rfc8725bis/) was waiting for
publication at the end of 2026) catalogs the traps:

- **`alg: none`.** Some libraries historically accepted unsigned tokens if the header said so.
  Always configure the expected algorithm on the verifier; never take it from the token.
- **Algorithm confusion.** A verifier expecting RS256 (asymmetric) is tricked into HS256
  (symmetric) and uses the *public* key as the HMAC secret, which the attacker also knows. Same fix:
  pin the algorithm per key.
- **No revocation.** A signed token is valid until it expires, even after logout or account
  compromise. Keep access-token lifetimes short (minutes), use refresh tokens that *can* be revoked
  centrally, and keep a small denylist of token IDs (`jti`) for emergencies.
- **Claims not validated.** Always check `iss` (issuer), `aud` (this API is the intended audience),
  `exp`/`nbf` (with small clock skew tolerance), and scopes. A token minted for service A should
  not be accepted by service B.
- **Size.** Tokens stuffed with roles and permissions grow to kilobytes, are sent on every request,
  and can exceed header or cookie limits (about 4 KB per cookie). Put coarse identity and scopes in
  the token; look up fine-grained permissions at the authorization layer.
- **Secrets in the payload.** The payload is encoded, not encrypted. Anyone holding the token can
  read it.
- **Key rotation.** Publish verification keys at a **JWKS** endpoint, put a `kid` (key ID) in each
  token header, and rotate by adding the new key to the JWKS *before* signing with it, keeping the old
  key published until all tokens signed with it have expired. Verifiers cache the JWKS and refetch
  when they see an unknown `kid` (rate-limited, so a flood of bogus `kid` values can't DoS the
  issuer).

### Service-to-service authentication: mTLS and SPIFFE

Inside the production network, services must authenticate each other too; that is the heart of
zero trust. **Mutual TLS (mTLS)** has both sides present certificates, so the server knows which
workload is calling (not just which IP), and the channel is encrypted.

The hard part is identity and certificate lifecycle at scale. **SPIFFE**
([overview](https://spiffe.io/docs/latest/spiffe-about/overview/)) standardizes workload identity:

- A **SPIFFE ID** is a URI naming a workload, for example
  `spiffe://prod.example.com/ns/payments/sa/ledger`.
- An **SVID** (SPIFFE Verifiable Identity Document) is a short-lived X.509 certificate or JWT
  carrying that ID.
- An agent (for example SPIRE) **attests** the workload (which node, which Kubernetes service
  account, which binary) before issuing an SVID, and rotates it automatically, often hourly.

Service meshes (Istio, Linkerd and others) implement this transparently in sidecars or, as in Istio's
[ambient mode](https://istio.io/latest/docs/ambient/overview/), in a shared per-node proxy for mTLS
plus optional waypoint proxies for HTTP-level policy, so application code makes plain calls while the mesh does mTLS and enforces policies such
as "only `checkout` may call `payments` on `POST /charges`." Google's internal equivalent is ALTS
([Application Layer Transport Security](https://cloud.google.com/docs/security/encryption-in-transit/application-layer-transport-security)).
See also [API Gateway, Service Discovery & Mesh](../building-blocks/gateway-discovery.md).

Short-lived certificates are the important design choice: if a certificate lives one hour, a stolen
one is useful for at most an hour, and you rarely need revocation lists.

### Authorization: RBAC, ABAC and ReBAC

Authentication says who you are; authorization says what you may do. Getting it wrong is the
number-one vulnerability in both OWASP lists: broken object-level authorization tops the API list, and
broken access control tops the general [OWASP Top 10:2025](https://owasp.org/Top10/2025/).

| Model | Rule shape | Strengths | Weaknesses | Example |
|---|---|---|---|---|
| RBAC (role-based) | User has role; role has permissions | Simple, auditable, matches org charts | Role explosion; can't express per-object rules | "Billing admins can issue refunds" |
| ABAC (attribute-based) | Policy over attributes of user, resource, action, environment | Expressive (time, location, data classification) | Policies hard to audit; "who can access X?" is hard to answer | "Doctors can read records of patients in their department during their shift" |
| ReBAC (relationship-based) | Access follows a graph of relationships | Natural for sharing, folders, groups, orgs; answers "who can access X?" | Needs a dedicated, consistent, fast graph service | "Alice can edit doc D because she is in group G which is an editor of folder F, which contains D" |

Real systems combine them: ReBAC for object sharing, RBAC for administrative functions, ABAC
conditions (IP range, device posture, data classification) layered on top. Policy engines like
[Open Policy Agent](https://www.openpolicyagent.org/) express ABAC-style policies as code.

**Google Zanzibar** ([USENIX ATC '19](https://www.usenix.org/conference/atc19/presentation/pang))
is the reference design for ReBAC at scale. It stores **relation tuples** such as
`doc:readme#viewer@group:eng#member` ("members of group eng are viewers of doc readme") and evaluates
checks by walking the relationship graph, with **userset rewrite rules** expressing things like
"editors are also viewers" and "viewers of a folder are viewers of its documents." Its design
answers two hard problems:

- **Consistency ("the new enemy problem").** If Alice removes Bob from a document and then adds
  secret content, a check served from a stale replica could let Bob see the new content. Zanzibar
  issues **zookies**, opaque consistency tokens tied to a Spanner timestamp; the client stores one
  with the content version, and checks are evaluated at a snapshot at least that fresh. See
  [Spanner](../papers/spanner.md) and [Consistency Models](../distributed/consistency-models.md).
- **Latency at scale.** Checks sit on the critical path of every request, so Zanzibar relies on
  aggressive caching, request deduplication, and denormalized indexes for deeply nested groups.
  The paper reports scaling to trillions of ACLs and millions of authorization checks per second,
  with 95th-percentile latency under 10 ms.

Open-source systems inspired by Zanzibar include [SpiceDB](https://authzed.com/spicedb) and
[OpenFGA](https://openfga.dev/). The architectural point is to **centralize the authorization
model** (one place to answer "can X do Y on Z?" and "who can access Z?") while keeping
**enforcement** in every service, close to the data.

### Zero trust and BeyondCorp

The traditional model is a castle and moat: a strong perimeter (VPN, firewall) and implicit trust
inside. It fails once an attacker gets one foothold inside, which phishing makes routine. Google's
**BeyondCorp** ([paper](https://research.google/pubs/beyondcorp-a-new-approach-to-enterprise-security/))
moved employee access to a model where:

- The network grants no privilege; corporate and coffee-shop networks are treated alike.
- Access decisions are made per request from **user identity plus device identity and state**
  (managed, patched, encrypted).
- All access goes through an **access proxy** that authenticates, authorizes and encrypts.

**BeyondProd** ([overview](https://cloud.google.com/docs/security/beyondprod)) applies the same
thinking to service-to-service traffic: mutually authenticated workload identities, policies on
which service may call which, and trusted, verified builds running on trusted machines. In system
design terms, zero trust means: **every hop authenticates, every request is authorized, every
identity is short-lived, and segmentation is by identity rather than by IP address.**

### Encryption in transit and at rest

**In transit.** TLS everywhere, including inside the data center (TLS 1.3 has a 1-RTT handshake and removes
legacy cipher suites; its specification is now [RFC 9846](https://datatracker.ietf.org/doc/rfc9846/),
which replaced RFC 8446 in July 2026). HSTS on public domains. mTLS between
services. Terminate TLS at the edge for performance and inspection, then re-encrypt to the
backend rather than sending plaintext over the internal network.

**Certificate lifetimes are shrinking, so renewal must be automated.** The CA/Browser Forum cut the
maximum lifetime of public TLS certificates from 398 to 200 days on 15 March 2026. It drops to 100 days
on 15 March 2027 and to 47 days on 15 March 2029
([schedule](https://www.digicert.com/blog/tls-certificate-lifetimes-will-officially-reduce-to-47-days)).
A yearly calendar reminder no longer works: use ACME everywhere, keep an inventory of certificates,
and alert when a renewal fails, not only when expiry is near. Certificate pinning in mobile apps and
partner allowlists are what usually breaks.

**Post-quantum migration has dates.** An attacker can record traffic today and decrypt it once a large
quantum computer exists ("harvest now, decrypt later"), so key exchange moves first and signatures
second.

- **Key exchange**: hybrid groups such as X25519MLKEM768 combine a classical exchange with ML-KEM, so
  the session stays safe if either one holds. They are standardized for TLS 1.3 in
  [RFC 10024](https://datatracker.ietf.org/doc/rfc10024/). For most teams this is an upgrade of the TLS
  library, load balancer and CDN settings, not an application change. Check the internal hops too.
- **Signatures**: ML-DSA (FIPS 204) and SLH-DSA (FIPS 205) replace RSA and ECDSA, but their signatures
  are kilobytes instead of tens to hundreds of bytes, which matters for certificates, tokens and
  per-request signing.
- **Deadlines**: in December 2026 NIST [accelerated its schedule](https://csrc.nist.gov/news/2026/accelerating-cryptographic-algorithm-transition).
  Curves below 384 bits, including P-256 and Ed25519, are already deprecated and are disallowed for new
  use after 2027. RSA and larger curves are deprecated after 2028, and all quantum-vulnerable public-key
  algorithms are planned to be disallowed after 2032. This binds US federal systems and, in practice,
  their suppliers; other standards tend to follow.
- **The design goal is crypto agility**: inventory where public-key algorithms are used, keep the
  algorithm in configuration next to the key ID rather than in code, and leave room for larger keys
  and signatures in schemas and headers. AES-256 and SHA-256 do not need replacing.

**At rest**, in layers:

| Layer | Protects against | Doesn't protect against |
|---|---|---|
| Disk / volume encryption (provider-managed) | Stolen or improperly decommissioned disks | Anyone with access through the database or OS |
| Database / storage-service encryption with KMS keys | Raw storage access; enables key-level access control and audit | Compromised application credentials |
| Application-level / field-level encryption | DBAs, backups, and logs seeing sensitive fields | Compromise of the application itself (it holds the keys) |

Major clouds encrypt data at rest by default (for example, Google Cloud's
[default encryption at rest](https://cloud.google.com/docs/security/encryption/default-encryption)).
That handles stolen disks. The decisions you actually make as an architect are about **who controls
the keys** and **which layer** sensitive fields need.

#### KMS and envelope encryption

Encrypting terabytes directly with a KMS is impractical: every operation would be a network call,
and the key-encryption key (KEK) should never leave the KMS's hardware. **Envelope encryption**
solves this with a two-level key hierarchy ([Google Cloud explanation](https://cloud.google.com/kms/docs/envelope-encryption),
[AWS KMS cryptography essentials](https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html)):

```mermaid
sequenceDiagram
    participant A as Application
    participant K as KMS (holds KEK in HSM)
    participant S as Storage
    Note over A,S: Write path
    A->>K: GenerateDataKey(key id = tenant-42 KEK)
    K->>A: plaintext DEK and DEK wrapped by KEK
    A->>A: encrypt object with DEK (AES-256-GCM), then discard plaintext DEK
    A->>S: store ciphertext and wrapped DEK together
    Note over A,S: Read path
    A->>S: fetch ciphertext and wrapped DEK
    A->>K: Decrypt(wrapped DEK) - authorized and audited
    K->>A: plaintext DEK
    A->>A: decrypt object, cache DEK briefly if needed
```

Why this is the standard design:

- **Performance.** Bulk encryption happens locally with a fast symmetric cipher; the KMS sees one
  small call per object (or per batch, with brief DEK caching).
- **Access control and audit.** Every unwrap is an authorized, logged KMS call, so "who decrypted
  tenant 42's data?" has an answer.
- **Blast radius.** Per-tenant or per-dataset KEKs mean one compromised key exposes one tenant.
- **Rotation is cheap.** Rotating the KEK creates a new key version for new wraps; old versions
  remain available to unwrap existing DEKs. To fully retire an old version you **re-wrap** DEKs
  (kilobytes) instead of re-encrypting data (terabytes).
- **Crypto-shredding.** Destroying a tenant's KEK makes all their data unreadable, including copies
  in backups, which is often the only practical way to honor deletion across immutable backups.

**Key rotation** policy: rotate KEKs on a schedule (yearly is common, more often for high-value
data) and immediately on suspected compromise; rotate DEKs by limiting how much data each one
encrypts. Customer-managed keys (the customer controls the KEK in their own KMS account) are a
common enterprise requirement: the customer can revoke access to their data by disabling the key.

### Secrets management

Secrets (database passwords, API keys, signing keys) leak through source code, container images,
CI logs, environment dumps, crash reports and laptops. The design goal is to have **as few
long-lived secrets as possible**, and to make the remaining ones short-lived, scoped, audited and
rotatable.

| Practice | Why |
|---|---|
| Workload identity instead of static keys (cloud IAM roles, SPIFFE, OIDC federation for CI) | No secret to steal; credentials are minted per workload and expire |
| Central secret manager (cloud secret manager, Vault or its open-source fork [OpenBao](https://openbao.org/)) with per-service access policies | One place to audit, rotate and revoke |
| Dynamic secrets (per-instance database credentials with TTL) | A leaked credential expires on its own and identifies its source |
| Inject at runtime, never bake into images or commit to Git | Images and repos are copied widely and kept forever |
| Secret scanning in pre-commit hooks and CI, including Git history | Catch the mistakes that will happen anyway |
| Automated rotation, tested regularly | A rotation procedure that has never run will fail during an incident |
| Redaction in logs and error reports | Secrets end up in stack traces and debug output |

### Multi-tenancy isolation

For SaaS platforms, the critical security property is that one tenant can never see or affect
another's data. AWS's [SaaS Lens](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)
names three models (the full treatment is in [Multi-Tenancy](../patterns/multi-tenancy.md)):

| Model | What is shared | Isolation strength | Cost per tenant | Operational load | Fits |
|---|---|---|---|---|---|
| Silo | Nothing: dedicated stack, account, or database per tenant | Strongest; infrastructure-level boundaries | Highest | Many stacks to deploy, monitor, upgrade | Regulated or very large enterprise tenants |
| Pool | Everything: shared services and tables, rows tagged by tenant ID | Weakest; enforced in code and policy | Lowest | One fleet | Long tail of small tenants |
| Bridge | Mixed: shared compute, per-tenant databases or schemas (or the reverse) | Medium | Medium | Medium | Most real platforms, often tiered by plan |

Pool-model isolation must be enforced **below** application code, not only by remembering to add
`WHERE tenant_id = ?`:

- Propagate tenant context from the authenticated token, never from a request parameter the client
  controls.
- Use database row-level security policies or tenant-scoped data-access layers that make unscoped
  queries impossible.
- Scope credentials per tenant where possible (for example, dynamically generated IAM policies
  restricted to the tenant's key prefix).
- Encrypt with per-tenant keys so a logic bug that crosses tenants still yields ciphertext.
- Isolate performance too: per-tenant rate limits and quotas so a noisy neighbor can't cause a
  denial of service for others (see [Rate Limiting](../building-blocks/rate-limiting.md)). Cell
  architectures (see [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md))
  bound the blast radius further.

### API security

The [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)
lists the most common API risks and was still the current edition at the end of 2026. The top of the list is dominated by authorization failures, not
cryptography:

| Risk | What it looks like | Design-level fix |
|---|---|---|
| API1 Broken Object Level Authorization | `GET /invoices/9876` returns another customer's invoice | Check ownership/permission on every object access, centrally |
| API2 Broken Authentication | Weak token validation, credential stuffing | Standard protocols, MFA, rate-limited login, token validation library |
| API3 Broken Object Property Level Authorization | Mass assignment (`"role":"admin"` in a profile update), over-exposed fields | Explicit allowlists of writable and readable fields per role |
| API4 Unrestricted Resource Consumption | Huge page sizes, expensive queries, unbounded uploads | Limits, quotas, rate limiting, pagination caps, timeouts |
| API5 Broken Function Level Authorization | Regular user calls `/admin/users` | Deny-by-default routing, role checks at the gateway and service |
| API6 Unrestricted Access to Sensitive Business Flows | Bots buying all tickets, mass account creation | Business-level rate limits, bot detection, friction for abuse-prone flows |
| API7 Server Side Request Forgery | Server fetches attacker-supplied URLs | Egress allowlists, block internal ranges (below) |
| API8 Security Misconfiguration | Verbose errors, permissive CORS, default credentials | Hardened defaults in the platform, config scanning |
| API9 Improper Inventory Management | Forgotten v1 endpoints, unprotected staging APIs | API catalog, gateway-only exposure, retire old versions |
| API10 Unsafe Consumption of APIs | Trusting third-party API responses blindly | Validate and sanitize upstream data like user input |

**Input validation.** Validate at the boundary against a schema (types, lengths, ranges, formats,
allowlists), reject unknown fields where mass assignment is a risk, and use parameterized queries
and safe templating so validation isn't your only defense against injection. Validate on the server
even if the client also does.

**SSRF.** Any feature that fetches a URL on a user's behalf (webhooks, link previews, image import,
PDF rendering) can be aimed at internal services or the cloud metadata endpoint
(`169.254.169.254`), which can hand out credentials. Defenses
([OWASP SSRF cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)):

- Route all outbound fetches through an **egress proxy** with an allowlist or a denylist of private,
  loopback and link-local ranges, applied **after DNS resolution** and on every redirect (to defeat
  DNS rebinding and redirect tricks).
- Run fetchers in an isolated network segment with no access to internal services.
- Require session-oriented metadata access, such as AWS
  [IMDSv2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html),
  which needs a token obtained with a PUT request and limits hop count, defeating most simple SSRF.

### LLM and agent features

A model that reads untrusted text and can call tools is a new trust boundary. **Prompt injection** is
the first entry in OWASP's [Top 10 for LLM applications](https://genai.owasp.org/llm-top-10/): text in a
web page, email or document can steer the model, and no filter stops this reliably. Design as if the
model's output were written by an attacker:

- **Authorize outside the model.** Run each tool call with the end user's identity and permissions, and
  check it in the tool's service, never in the prompt.
- **Break the dangerous combination.** One agent session should not have private data, untrusted content
  and a way to send data out all at once. Remove one of the three, usually with an egress allowlist.
- **Gate irreversible actions** (payments, deletion, external messages) behind explicit user approval.
- **Sandbox generated code** and validate model output like any other user input before it reaches a
  shell, SQL or HTML.

### DDoS defense in layers

```mermaid
flowchart LR
    A["Attack traffic<br/>and real users"] --> B["Anycast edge network<br/>absorbs volumetric L3/L4"]
    B --> C["CDN and WAF<br/>L7 filtering, bot rules"]
    C --> D["Rate limiting<br/>per IP, token, tenant"]
    D --> E["Load balancer<br/>connection limits"]
    E --> F["Service<br/>load shedding, cheap rejects"]
    G["Origin firewall<br/>accept only from CDN ranges"] -.-> E
```

| Layer | Attack type | Defense |
|---|---|---|
| Network (L3/L4) | Volumetric floods (UDP reflection/amplification), SYN floods | Anycast to spread load across many edge sites, provider scrubbing, SYN cookies |
| Edge / CDN (L7) | HTTP floods, credential stuffing, scraping | WAF rules, bot detection, challenges, caching so floods hit cache not origin |
| Gateway | Abusive clients | Per-key and per-IP rate limits, quotas, request size limits |
| Application | Expensive requests (search, report generation) | Cost-aware limits, load shedding by priority, timeouts, queueing with admission control |
| Origin | Attackers bypassing the CDN | Accept traffic only from the CDN (IP allowlist or authenticated origin pulls) |

Design consequences: keep the origin hidden, make the cheapest possible rejection happen as early
as possible, and make sure autoscaling has a maximum so an attack becomes degraded service rather
than an unbounded bill. See AWS's [DDoS resiliency best practices](https://docs.aws.amazon.com/whitepapers/latest/aws-best-practices-ddos-resiliency/welcome.html)
and the [CDN & Edge](../building-blocks/cdn.md) page.

### Supply-chain security

Your production system includes every dependency, base image, build tool and CI runner that touched
it. OWASP ranked software supply chain failures third in its 2025 Top 10. Three incidents illustrate the
range: Log4Shell ([CVE-2021-44228](https://nvd.nist.gov/vuln/detail/CVE-2021-44228))
showed how hard it is to answer "where do we run this library?" without an inventory; the xz
utils backdoor ([CVE-2024-3094](https://nvd.nist.gov/vuln/detail/CVE-2024-3094)) showed a
malicious maintainer inserting a backdoor into a widely used compression library; and the
self-replicating Shai-Hulud worm of September 2025 stole developer credentials and used them to
compromise over 500 npm packages
([CISA alert](https://www.cisa.gov/news-events/alerts/2025/09/23/widespread-supply-chain-compromise-impacting-npm-ecosystem)).

Regulation now assumes you have this inventory. Since 11 September 2026 the EU
[Cyber Resilience Act](https://digital-strategy.ec.europa.eu/en/policies/cra-reporting) requires
manufacturers of products with digital elements to send an early warning within 24 hours of learning
that a vulnerability is being actively exploited.

| Control | What it gives you |
|---|---|
| **SBOM** (software bill of materials, in [SPDX](https://spdx.dev/) or [CycloneDX](https://cyclonedx.org/) format) generated at build time | Answer "which services ship library X version Y?" in minutes, not weeks |
| Dependency pinning with lockfiles and hash verification, plus a cooldown of a few days before adopting new releases | Builds don't silently pull new, possibly malicious versions; many hijacked releases are caught within days |
| Curated internal mirrors / proxies for packages | Control and scan what enters; resilience to upstream removal |
| **[SLSA](https://slsa.dev/)** build provenance | Verifiable record of what source, builder and steps produced an artifact; higher [levels](https://slsa.dev/spec/v1.2/build-track-basics) require a hosted, hardened build platform with signed provenance |
| **Signed artifacts** (for example with [Sigstore](https://docs.sigstore.dev/) / cosign) | Deploy-time proof that the artifact came from your pipeline |
| Admission control that verifies signatures and provenance | Unsigned or unknown images cannot run in production |
| Least-privilege, ephemeral CI runners | A compromised build job can't reach production or steal long-lived secrets |

This connects directly to [build once, deploy many](deployment.md#build-once-deploy-many): sign the
digest once at build time and verify it at every deployment.

### Audit logging and privacy

**Audit logs** record who did what to which resource, when, from where, and with what result. They
serve security investigations, compliance, and customer trust ("show me every access to my data").
Requirements that differ from ordinary application logs:

- **Coverage**: all administrative actions, permission changes, data exports, access to sensitive
  data, authentication events, and key usage (KMS logs).
- **Fields**: actor (user and service identity), action, resource, timestamp, source IP or device,
  request ID, outcome, and the reason or ticket for privileged access.
- **Integrity**: append-only storage in a separate account or project that the audited systems
  can't modify; tamper evidence (hash chaining or object locks).
- **Retention**: long, by policy or regulation (often one year or more), and separate from
  debug-log retention.
- **Access to audit logs is itself audited.**

**Privacy by design** principles that change architecture:

- **Data minimization.** Don't collect what you don't need; the safest data is data you never
  stored. Every field in a schema review should have a purpose.
- **Purpose limitation and classification.** Tag data by sensitivity (public, internal,
  confidential, personal, special category) and enforce handling rules by tag: encryption, access,
  retention, residency.
- **Retention.** Define a retention period for each data class and enforce it with automated
  deletion (TTLs, lifecycle rules, partition drops), not good intentions.
- **Deletion.** A user deletion request must reach every copy: primary stores, replicas, caches,
  search indexes, analytics warehouses, event logs, and backups. Design a deletion pipeline that
  fans out to every system holding personal data (keyed by a user ID), and use crypto-shredding
  (per-user or per-tenant keys) for immutable stores and backups.
- **Pseudonymization.** Analytics rarely needs real identities; replace them with stable
  pseudonymous IDs and keep the mapping in a tightly controlled service.
- **Residency.** Regulations may require certain data to stay in a jurisdiction, which constrains
  replication and multi-region designs (see [Multi-Region & Cell-Based Architecture](../patterns/multi-region-cells.md)).
- **No personal data in logs and telemetry** beyond what is necessary, with redaction enforced by
  the logging libraries (see [Observability](observability.md#structured-logging-levels-and-sampling)).

## How it works under the hood

### Where authorization checks run

A robust layout has three enforcement points:

1. **Edge / gateway**: authenticates the token, rejects malformed or unauthenticated requests,
   applies coarse checks (scope, route-level role) and rate limits. Cheap, but it doesn't know
   about objects.
2. **Service**: performs the object-level check ("may this principal read invoice 9876?") by calling
   the authorization service or a local policy library. This is the check that prevents BOLA, and
   it can't be delegated to the gateway.
3. **Data layer**: row-level security or tenant-scoped credentials as a backstop for bugs in step 2.

The authorization service sits on the critical path, so it needs the same treatment as any
critical dependency: low-latency caching, regional replicas, a defined behavior when it is
unavailable (almost always **fail closed** for writes and sensitive reads), and its own SLO.

### Token validation at scale

With asymmetric tokens, every service validates locally using cached public keys from the issuer's
JWKS endpoint, so the identity provider is not on the per-request path. Signature verification costs
tens of microseconds for ECDSA or Ed25519 verification, roughly comparable or less for RSA
verification, so it is rarely a bottleneck. The identity provider remains critical for logins and
token refreshes; if it is down for longer than the access-token lifetime, users start getting
logged out. Short lifetimes improve revocation and worsen this dependency, which is a real
trade-off to tune (5–15 minutes is common).

## Trade-offs

| Decision | Option A | Option B | Guidance |
|---|---|---|---|
| Session vs JWT | Opaque session (instant revocation) | JWT (stateless verification) | Sessions for first-party browsers; short-lived JWTs for APIs and service calls |
| Token lifetime | Long (hours) | Short (minutes) | Short access tokens plus revocable refresh tokens |
| Authz model | RBAC | ReBAC (Zanzibar-style) | RBAC for admin functions; ReBAC when users share objects with each other |
| Authz placement | Central service | Library in each service | Central model and data; enforce in-service with caching |
| Tenancy | Silo | Pool | Pool for the long tail, silo for regulated or large tenants (bridge in between) |
| Key control | Provider-managed keys | Customer-managed keys | Customer-managed when contracts or regulation require revocable control |
| Key exchange | Classical only | Hybrid post-quantum | Hybrid wherever both ends support it, starting with long-lived confidential data |
| Service auth | Network ACLs / IP allowlists | mTLS with workload identity | mTLS; IPs are not identities in dynamic infrastructure |
| Authz failure | Fail open | Fail closed | Fail closed for anything sensitive; fail open only for low-risk reads with explicit sign-off |

## Numbers to remember

- Argon2id minimum (OWASP): ~19 MiB memory, 2 iterations, parallelism 1; bcrypt work factor ≥ 10.
- Password hashing cost: tens to hundreds of ms per hash; 1,000 logins/s at 100 ms ≈ 100 cores.
- Access tokens: 5–60 minutes (often 5–15); refresh tokens: hours to weeks, rotated on use.
- Workload certificates (SPIFFE SVIDs): commonly rotated hourly or every few hours.
- Cookie size limit: about 4 KB.
- Public TLS certificates: 200 days maximum, 100 from 15 March 2027, 47 from 15 March 2029.
- TLS 1.3 full handshake: 1 round trip; cross-continent RTT 70–150 ms makes connection reuse
  important.
- Zanzibar (published figures): trillions of ACLs, millions of checks per second, p95 under 10 ms.

## Failure modes and gotchas

- **Authorization by obscurity.** Random UUIDs in URLs are not access control; they leak through
  logs, referrers and shared links.
- **Trusting the client for identity or tenancy.** Tenant ID or user ID taken from a request body or
  header the client controls, instead of from the verified token.
- **Long-lived credentials everywhere.** Cloud access keys in CI, database passwords unchanged for
  years. When one leaks, you can't tell where it was used or rotate it quickly.
- **Security services as single points of failure.** The identity provider, KMS or authorization
  service goes down and takes everything with it. Give them SLOs, regional redundancy and
  defined failure behavior (cached keys, cached decisions with short TTLs).
- **Over-broad internal trust.** "It's internal, so no auth" turns one compromised service into a
  full breach. Every internal API authenticates and authorizes.
- **Logging secrets and personal data**, then shipping logs to a third-party vendor with broader
  access than the production database.
- **Expired certificates.** Shorter lifetimes turn one forgotten manual renewal into a yearly, then a
  monthly, outage risk. Automate issuance and alert on failed renewals.
- **Forgotten assets**: old API versions, staging environments with production data, abandoned
  buckets. Inventory them, or attackers will.
- **Incomplete deletion**: data deleted from the primary store but alive in search indexes,
  analytics copies and backups.

## In the real world

- **Google Zanzibar**: global, consistent authorization for Google's products, with the new-enemy
  problem and zookies ([USENIX ATC '19](https://www.usenix.org/conference/atc19/presentation/pang)).
- **Google BeyondCorp and BeyondProd**: zero trust for employee access and for production service
  traffic ([BeyondCorp paper](https://research.google/pubs/beyondcorp-a-new-approach-to-enterprise-security/),
  [BeyondProd](https://cloud.google.com/docs/security/beyondprod)).
- **Google ALTS**: mutual authentication and encryption for service-to-service RPCs
  ([ALTS whitepaper](https://cloud.google.com/docs/security/encryption-in-transit/application-layer-transport-security)).
- **AWS SaaS isolation**: silo, pool and bridge models in practice
  ([SaaS Lens](https://docs.aws.amazon.com/wellarchitected/latest/saas-lens/silo-pool-and-bridge-models.html)).
- **Log4Shell and xz utils** made SBOMs and supply-chain provenance mainstream
  ([CVE-2021-44228](https://nvd.nist.gov/vuln/detail/CVE-2021-44228),
  [CVE-2024-3094](https://nvd.nist.gov/vuln/detail/CVE-2024-3094)).
- See the [Payment System case study](../case-studies/payment-system.md) and the
  [Stripe](../real-world/stripe.md) page for security in a high-stakes domain.

!!! tip "Principal's lens"
    A mid-level engineer adds authentication to a service. A principal engineer designs the
    **identity and authorization fabric** for the whole platform: one way for users to log in, one
    workload identity system, one authorization model, one KMS hierarchy, one audit pipeline, all
    provided by the platform with safe defaults, so a new service gets them by importing a library
    rather than by its authors being security experts. They think in blast radius ("what can an
    attacker do with this one credential, and for how long?") and drive it down with short-lived
    credentials, per-tenant keys and cell boundaries. They treat security services as tier-0
    dependencies with SLOs and failure modes, because an outage of the identity provider is a total
    outage. And they make the secure path the easy path; if engineers have to fight the platform to
    do the right thing, they will eventually stop.

## Interview angle

Security appears in most design interviews as "how do users authenticate?", "how do you make sure
users only see their own data?", and in case studies like payments, file sharing and multi-tenant
SaaS. Strong answers:

- Name standard protocols (OIDC with authorization code + PKCE, short-lived tokens, mTLS between
  services) instead of inventing schemes.
- Put the object-level authorization check in the right place and explain why the gateway alone is
  not enough.
- Mention encryption at rest with envelope encryption and per-tenant keys when the data is
  sensitive, and explain the deletion story.
- Apply STRIDE quickly to the riskiest component (file parsing, URL fetching, admin APIs).

Sample questions:

1. Design authentication and authorization for a Google Docs-like sharing model.
2. How would you let third-party apps access user data in your platform?
3. How do you rotate a signing key used for JWTs without logging everyone out?
4. A customer requires that you be unable to read their data if they revoke access. How?
5. Your webhook feature lets users enter any URL. What could go wrong, and how do you prevent it?

## Check yourself

??? question "Why is the authorization code flow with PKCE preferred over the implicit flow for single-page apps?"
    The implicit flow returns the access token directly in the redirect URL fragment, exposing it
    to browser history, referrers and injected scripts, with no way to bind it to the client. The
    code flow returns a short-lived code that must be exchanged at the token endpoint, and PKCE
    ensures only the client that started the flow (holder of the `code_verifier`) can redeem it,
    even without a client secret. Current best practice (RFC 9700) deprecates the implicit flow.

??? question "Your JWT access tokens live 24 hours. A user's laptop is stolen. What's the problem and how do you fix it?"
    The tokens on the laptop remain valid for up to 24 hours regardless of logout or password
    reset, because verifiers check only the signature and expiry. Shorten access-token lifetimes
    to minutes, use refresh tokens that are revoked centrally on logout or password reset, keep an
    emergency denylist of token IDs, and consider sender-constrained tokens (DPoP or mTLS-bound) so
    a copied token is useless without the device's key.

??? question "Why does envelope encryption make key rotation cheap?"
    Data is encrypted with data keys (DEKs); only the small wrapped DEKs depend on the key-encryption
    key (KEK) in the KMS. Rotating the KEK means new DEKs are wrapped with the new version, while old
    versions still unwrap existing DEKs. To retire an old version entirely you re-wrap kilobytes of
    DEKs rather than re-encrypting terabytes of data.

??? question "What is the 'new enemy' problem in Zanzibar, and how do zookies solve it?"
    If a permission is revoked and then new content is added, a check evaluated against a stale
    replica might still grant the revoked user access to the new content. Zanzibar returns a zookie
    (a consistency token encoding a timestamp) when content is modified; later checks for that
    content are evaluated at a snapshot at least as fresh as the zookie, so any check on the new
    content always sees the revocation that preceded it.

??? question "Pool, silo or bridge for a B2B SaaS with 5,000 small customers and 10 banks?"
    Typically bridge in a tiered way: pool the small customers on shared infrastructure with strong
    tenant-context enforcement (row-level security, per-tenant keys, rate limits), and silo the
    banks with dedicated databases or full stacks and customer-managed keys to meet their regulatory
    and contractual requirements. The cost of silos is justified only where contracts and risk
    require it.

??? question "List three defenses against SSRF in a link-preview feature."
    Send all fetches through an egress proxy that blocks private, loopback and link-local addresses
    after DNS resolution and on every redirect; run the fetcher in an isolated network segment with
    no route to internal services or credentials; and enforce IMDSv2 (or the equivalent) so the
    metadata service can't be read by a simple GET. Also limit response size and time, and allow
    only http/https schemes.

## Further reading

- [OWASP Top 10:2025](https://owasp.org/Top10/2025/) and
  [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)
- [NIST: cryptographic algorithm transition timelines](https://csrc.nist.gov/projects/crypto-transitions)
- [OAuth 2.0 Security Best Current Practice (RFC 9700)](https://datatracker.ietf.org/doc/html/rfc9700)
  and [JWT Best Current Practices (RFC 8725)](https://datatracker.ietf.org/doc/html/rfc8725)
- [Zanzibar: Google's Consistent, Global Authorization System](https://www.usenix.org/conference/atc19/presentation/pang)
- [BeyondCorp: A New Approach to Enterprise Security](https://research.google/pubs/beyondcorp-a-new-approach-to-enterprise-security/)
- [SPIFFE overview](https://spiffe.io/docs/latest/spiffe-about/overview/)
- [Google Cloud: Envelope encryption](https://cloud.google.com/kms/docs/envelope-encryption)
- [SLSA framework](https://slsa.dev/)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
