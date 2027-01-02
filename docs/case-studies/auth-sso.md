# Design an Authentication & Single Sign-On Service

!!! abstract "The problem in one minute"
    Build the identity provider (IdP) behind "Sign in": an Okta-, Auth0- or Keycloak-like service that
    verifies who a user is (passwords, passkeys, MFA, enterprise SAML or OIDC federation), keeps a
    single sign-on session so one login covers every app, and issues OAuth 2.0 and OpenID Connect tokens
    that APIs validate without calling back. It is **tier-0**: when it is down nobody can log in, and once
    access tokens expire, users and services start failing too. The design tension runs through every
    section: **stateless tokens** make validation fast and keep the IdP off the request path, but cannot be
    revoked; **server-side state** (sessions, rotating refresh tokens with reuse detection) restores control
    and puts a database on a hot path. Around that sit the attacks that shape the architecture: credential
    stuffing (which turns your deliberately slow password hashing into a denial-of-service amplifier), token
    theft, phishing (which only passkeys really defeat) and **account recovery**, the path attackers use when
    the front door is strong. This page is about **authentication**; deciding what an authenticated principal
    may do is the [authorization service](authorization-service.md).

## 1. Clarify the problem

| Question | Assumed answer | Why it matters |
| --- | --- | --- |
| Whose identities? | Consumer accounts (~100M registered, ~10M daily active) plus workforce users of ~5,000 enterprise tenants | Two populations with different login methods |
| Which apps? | ~500 OAuth clients: first-party web and mobile, partner integrations, internal services | Client types decide flows |
| Login methods? | Password, passkeys (WebAuthn), social login, enterprise SSO via SAML 2.0 and OIDC | Federation broker design |
| MFA? | Required for workforce and admins; risk-based for consumers | Step-up and assurance levels |
| Protocols out? | OIDC and OAuth 2.0 for apps; SAML 2.0 for legacy enterprise apps | Two token formats, two signing paths |
| Session length? | IdP session up to 30 days with "remember me"; access tokens ~10 minutes | Revocation window vs load |
| Availability? | Login and token endpoints 99.99%, multi-region | Tier-0 dependency analysis |
| Regulation? | Audit trail of every authentication event, data residency for EU tenants | Audit pipeline, regional cells |
| Authorization in scope? | Only coarse OAuth scopes; fine-grained permissions belong to a separate service | Keeps tokens small |

## 2. Requirements

**Functional**

- Register and log in users with password, passkeys, social and enterprise federation; enroll and verify
  MFA factors (TOTP, push with number matching, WebAuthn).
- Act as an OpenID Provider and OAuth 2.0 authorization server: authorization code with PKCE, client
  credentials, refresh tokens; discovery, JWKS, userinfo, revocation and introspection endpoints.
- Act as a SAML 2.0 identity provider for apps that need it, and as a SAML/OIDC relying party to customers'
  own IdPs ("bring your own IdP").
- SSO sessions across apps; logout that propagates to apps (back-channel logout).
- Self-service account recovery and admin-assisted recovery.
- Admin APIs for tenants, clients, connections, policies; an immutable audit log.

**Non-functional**

- **Availability:** 99.99% for `/authorize`, `/token` and JWKS; resource servers keep validating tokens during
  an IdP outage.
- **Latency:** token endpoint p99 under ~100 ms; interactive login server time under ~300 ms excluding the
  user and deliberate password-hashing cost.
- **Security:** OAuth 2.0 Security BCP compliance ([RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700)).
  [OAuth 2.1](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/), which folds the same rules into the
  core spec, was still an Internet-Draft in December 2026, so cite the RFC as the requirement.
  Also: OWASP password storage, phishing-resistant MFA available to everyone, and no long-lived bearer secrets
  in browsers.
- **Revocation:** a disabled account or revoked session loses access within one access-token lifetime
  (minutes), and immediately on high-risk APIs.
- **Abuse resistance:** survive credential-stuffing at 100x normal login volume without degrading real users.

**Out of scope:** fine-grained authorization ([authorization service](authorization-service.md)), user
profile data beyond identity claims, workload identity for service meshes (see
[security architecture](../operations/security.md) for mTLS and SPIFFE).

## 3. Back-of-the-envelope estimates

**Interactive logins.** Most sessions are long-lived, so assume ~2 interactive logins per daily active user:

$$
\frac{2 \times 10^7 \text{ logins/day}}{10^5 \text{ s/day}} = 200 \text{ logins/s average},\ \ \sim 600/\text{s at peak}
$$

Workforce traffic is sharply peaked at the start of the working day in each time zone.

**Password hashing is the expensive operation, on purpose.** OWASP recommends Argon2id with at least
19 MiB of memory, 2 iterations and parallelism 1
([Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)).
Assume that costs ~50 ms of one core on your hardware (measure it):

$$
600 \text{ logins/s} \times 0.05 \text{ s} = 30 \text{ cores},\qquad 600 \times 0.05 \times 19 \text{ MiB} \approx 0.6 \text{ GB of hashing memory in flight}
$$

Now a credential-stuffing attack at an assumed 20,000 attempts/s:

$$
2 \times 10^4 \times 0.05 \text{ s} = 1{,}000 \text{ cores},\qquad 1{,}000 \text{ concurrent hashes} \times 19 \text{ MiB} \approx 19 \text{ GB}
$$

The defense that keeps you secure also makes every guess expensive **for you**. Cheap checks (rate limits,
bot detection, breached-credential screening) must run before the hash, and hashing must run in an isolated
pool so an attack cannot starve token refreshes (section 7.6).

**Token refreshes dominate writes.** With ~5M concurrently active clients and a 10-minute access token:

$$
\frac{5 \times 10^6}{600 \text{ s}} \approx 8{,}300 \text{ refreshes/s average},\ \ \sim 25{,}000/\text{s at peak}
$$

With refresh-token rotation, each refresh is a conditional write on the token family (swap the current token
for a new one) plus a history append. 25K transactions/s is beyond a single relational primary (~5K–20K
writes/s), so the refresh-token store is partitioned from day one, by token family.

**Token validation costs the IdP nothing.** Suppose APIs serve 2M RPS in total. With signed JWT access tokens,
each API validates locally with cached public keys in tens of microseconds, which is a fleet-wide cost of
roughly 2M × 50 µs = 100 cores spread across thousands of services and **zero** requests to the IdP. With
opaque tokens and introspection ([RFC 7662](https://datatracker.ietf.org/doc/html/rfc7662)), the IdP would
serve 2M RPS on the critical path of every API call. That single number decides the token format for most
traffic.

**State sizes.**

| State | Count | Size each | Total |
| --- | --- | --- | --- |
| Users and credentials | 1.2 × 10⁸ | ~2 KB (profile, hash, factors) | ~240 GB |
| IdP SSO sessions | ~6 × 10⁷ active | ~1 KB | ~60 GB |
| Refresh token families | ~1.5 × 10⁸ | ~300 B (hash, family, state) | ~45 GB |
| WebAuthn credentials | ~5 × 10⁷ | ~500 B (credential ID, public key, counter) | ~25 GB |
| Audit events | ~10⁹/day (logins, MFA, refreshes, admin) | ~400 B | ~400 GB/day |

Everything except audit fits comfortably in a replicated database with a memory cache; the hard
requirements are consistency and availability, not size.

## 4. API design

The public surface is defined by standards, which is a feature: every client library already speaks it.

| Endpoint | Standard | Purpose |
| --- | --- | --- |
| `GET /.well-known/openid-configuration` | OIDC Discovery | Endpoints, supported algorithms, issuer |
| `GET /authorize` | [RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749), [RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636) | Interactive login, consent, returns an authorization code |
| `POST /token` | RFC 6749 | Exchange code (with PKCE verifier), refresh, client credentials |
| `GET /jwks.json` | [RFC 7517](https://datatracker.ietf.org/doc/html/rfc7517) | Public signing keys, by `kid` |
| `GET /userinfo` | [OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html) | Claims about the user |
| `POST /revoke` | [RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009) | Revoke a refresh (or access) token |
| `POST /introspect` | [RFC 7662](https://datatracker.ietf.org/doc/html/rfc7662) | Token status for high-risk resource servers |
| `GET /logout` | OIDC RP-initiated logout | End the IdP session; back-channel logout to apps |
| `POST /saml/{tenant}/acs` | SAML 2.0 | Assertion consumer when brokering to a customer's SAML IdP |
| `GET /saml/idp/sso` | SAML 2.0 | SSO for SAML service providers |

**Authorization request (public client, here a mobile app, with PKCE):**

```http
GET /authorize?response_type=code
  &client_id=shop-mobile
  &redirect_uri=https%3A%2F%2Fshop.example.com%2Fcallback
  &scope=openid%20profile%20orders.read
  &state=af0ifjsldkj
  &nonce=n-0S6_WzA2Mj
  &code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
  &code_challenge_method=S256
```

**Token exchange and response:**

```http
POST /token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code=SplxlOBeZQQYbYS6WxSbIA
&redirect_uri=https%3A%2F%2Fshop.example.com%2Fcallback
&client_id=shop-mobile&code_verifier=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk

200 OK
{ "access_token": "eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjYtMTItYSIsInR5cCI6ImF0K2p3dCJ9...",
  "token_type": "Bearer", "expires_in": 600,
  "refresh_token": "rt_7Qh...opaque...",
  "id_token": "eyJ..." }
```

The access token follows the JWT profile of [RFC 9068](https://datatracker.ietf.org/doc/html/rfc9068)
(`typ: at+jwt`; claims `iss`, `sub`, `aud`, `exp`, `iat`, `jti`, `client_id`, plus `scope`). The refresh
token is **opaque** to the client: a family ID plus a random secret, integrity-protected with a MAC, of which
only the secret's hash is stored server-side, because it must be revocable and rotatable. RFC 9700 allows
encoding the grant in the token this way to route lookups, provided its integrity is protected.

The authorization server must match `redirect_uri` against the registered value by **exact string
comparison** (RFC 9700 makes this a MUST; pattern matching has caused many open-redirect and code-theft
bugs), and binds each code to the client, the redirect URI and the PKCE challenge.

## 5. Data model

```mermaid
erDiagram
    TENANT ||--o{ USER : "contains"
    TENANT ||--o{ CONNECTION : "federates via"
    USER ||--o{ CREDENTIAL : "authenticates with"
    USER ||--o{ FEDERATED_IDENTITY : "linked to"
    USER ||--o{ SSO_SESSION : "has"
    SSO_SESSION ||--o{ REFRESH_FAMILY : "grants"
    REFRESH_FAMILY ||--|{ REFRESH_TOKEN : "rotates through"
    CLIENT ||--o{ REFRESH_FAMILY : "issued to"
    USER {
        string user_id PK
        string tenant_id FK
        string email_normalized
        string status
        bigint credential_version
        timestamp created_at
    }
    CREDENTIAL {
        string credential_id PK
        string user_id FK
        string type
        string secret_or_public_key
        string params
        bigint sign_count
        timestamp last_used
    }
    FEDERATED_IDENTITY {
        string provider PK
        string external_sub PK
        string user_id FK
    }
    SSO_SESSION {
        string sid PK
        string user_id FK
        timestamp auth_time
        string amr
        string acr
        bigint credential_version
        timestamp idle_expires
        timestamp absolute_expires
    }
    REFRESH_FAMILY {
        string family_id PK
        string sid FK
        string client_id FK
        string status
        string current_token_hash
        bigint generation
        bigint credential_version
        timestamp last_used
        timestamp expires_at
    }
    REFRESH_TOKEN {
        string token_hash PK
        string family_id FK
        bigint generation
        timestamp issued_at
    }
    CLIENT {
        string client_id PK
        string type
        string redirect_uris
        string grant_types
        string auth_method
    }
    CONNECTION {
        string connection_id PK
        string tenant_id FK
        string protocol
        string metadata
        string email_domains
    }
```

Plus `SIGNING_KEY (kid, alg, state, not_before, retire_after, wrapped_private_key)` and an append-only
`AUDIT_EVENT` stream.

| Data | Access pattern | Store | Why |
| --- | --- | --- | --- |
| Users, credentials, federated identities, clients, connections | Point lookups by normalized email or ID; unique constraints | Relational, partitioned by tenant, replicated across regions | Uniqueness of email per tenant and transactional factor changes need ACID |
| SSO sessions | Read on every `/authorize`; written at login and on idle refresh | Regional replicated KV with a memory cache | Hot, small, TTL-driven |
| Refresh tokens | Compare-and-set on every refresh (~25K/s peak) | Partitioned store keyed by `family_id` (read from the token) with conditional writes; old token hashes kept as history | Reuse detection needs a linearizable swap of the current token per family |
| Signing keys | Read at startup and on rotation | Private keys wrapped by KMS/HSM; public keys published via JWKS on a CDN | Keys never stored in plaintext; verification keys globally cached |
| Audit events | Append; query by user, tenant, time | Kafka to write-once object storage plus a search index | Integrity and long retention ([security](../operations/security.md)) |

Two schema details matter. `credential_version` increments on password change, factor removal or account
lock, and is copied into sessions and refresh families, so a single comparison invalidates everything issued
before a security event. And refresh tokens are stored **hashed** (like passwords, but a fast hash suffices
because they are high-entropy random strings), so a database leak does not leak usable tokens.

## 6. High-level design

```mermaid
flowchart LR
    U["Browser or mobile app"] --> EDGE["Edge<br/>WAF, bot signals, rate limits"]
    EDGE --> LOGIN["Login and authorize service<br/>stateless, UI and flows"]
    EDGE --> TOKEN["Token service<br/>code exchange, refresh, client credentials"]
    LOGIN --> RISK["Risk engine<br/>IP, device, velocity, breached creds"]
    LOGIN --> HASH["Password verifier pool<br/>isolated, Argon2id"]
    LOGIN --> MFA["MFA and WebAuthn service"]
    LOGIN --> FED["Federation broker<br/>SAML and OIDC to customer IdPs"]
    LOGIN --> SESS[("SSO session store")]
    LOGIN --> UDB[("Users and credentials DB")]
    TOKEN --> RT[("Refresh token store<br/>partitioned by family")]
    TOKEN --> SIGN["Signer<br/>keys unwrapped via KMS"]
    SIGN --> JWKS["JWKS on CDN"]
    API["Resource servers"] -.->|"cached public keys"| JWKS
    LOGIN --> AUD["Audit stream"]
    TOKEN --> AUD
    AUD --> WORM[("Write-once audit store")]
```

**Login path (first app).** The app redirects to `/authorize` with PKCE. The edge applies rate limits and bot
checks. The login service resolves the tenant and **home realm** (an email domain mapped to a customer's
enterprise connection sends the user to their IdP; otherwise local login). For a password, the risk engine
runs cheap checks first, then the isolated verifier pool hashes and compares. MFA or passkeys follow per
policy. The service creates an **SSO session**: an `HttpOnly`, `Secure` cookie on the IdP's domain with at
least 64 bits of entropy, per OWASP's
[session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
Use `SameSite=Lax`, not the `Strict` that OWASP prefers for ordinary sites: every SSO request arrives as a
cross-site top-level redirect from an app, and a `Strict` cookie would not be sent with it. The service then
issues a short-lived, single-use authorization code bound to the client, redirect URI and PKCE challenge, and
redirects back.

**SSO path (second app).** The second app's redirect arrives with the IdP session cookie. If the session
satisfies the app's policy (assurance level, `max_age`), the user sees no login page at all:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A2 as App 2
    participant L as Login service
    participant S as Session store
    participant T as Token service
    B->>A2: open app 2 (no app session)
    A2-->>B: redirect to /authorize with PKCE challenge
    B->>L: GET /authorize (IdP session cookie sid)
    L->>S: load sid, check idle and absolute expiry, credential_version
    S-->>L: valid, auth_time 08:02, amr pwd+hwk
    L->>L: policy check: app 2 needs MFA within 12 h, satisfied
    L-->>B: redirect to app 2 callback with code
    B->>A2: callback with code and state
    A2->>T: POST /token with code and code_verifier
    T->>T: verify PKCE, mint ID and access tokens, start refresh family
    T-->>A2: tokens
```

**Token path.** The token service exchanges codes, rotates refresh tokens and mints client-credentials tokens.
It signs JWTs in-process with a private key unwrapped from KMS at startup. Resource servers validate locally
against the JWKS, which is served from a CDN and cached by every verifier (section 7.2 covers how long).

## 7. Deep dives

### 7.1 Sessions, tokens and the revocation problem

There are three layers of "logged in," each with a different lifetime and revocation story:

| Layer | Held by | Format | Lifetime | Revocation |
| --- | --- | --- | --- | --- |
| IdP SSO session | Browser cookie on the IdP domain | Opaque ID → server-side record | Idle ~hours, absolute up to 30 days | Delete the record: instant |
| Refresh token | The app (server-side for confidential clients, device storage for mobile) | Opaque, rotating | Days to weeks, expires on inactivity | Mark the family revoked: effective at next refresh |
| Access token | The app, sent to APIs | Signed JWT | ~5–15 minutes | Not revocable by itself; expires |

**Why not long-lived JWTs?** Because nothing can take one back: a stolen token, a fired employee or a
compromised account keeps access until `exp`. **Why not opaque tokens everywhere?** Because every API call
would need an introspection round trip to the IdP (2M RPS in our estimate). Short-lived JWTs plus revocable
refresh tokens is the standard compromise, and the security page's [JWT pitfalls](../operations/security.md)
cover the validation rules every resource server must follow.

**Closing the revocation window when minutes are too long.**

1. **Event-driven denylist.** On "disable user" or "revoke session," publish an event with the `sub` or
   `sid` and a timestamp; gateways keep an in-memory set and reject tokens issued before that timestamp for
   that subject until they expire. The set stays small because entries expire with the token lifetime.
2. **Introspection for high-risk APIs only** (money movement, admin actions): a synchronous check is
   affordable on a few hundred RPS.
3. **Sender-constrained tokens** so theft alone is useless: mTLS-bound tokens or DPoP
   ([RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449)) bind a token to a key the client holds.
4. **Back-channel logout**: the IdP POSTs a signed Logout Token (containing `sub` and/or `sid`) to each app's
   registered endpoint so apps end their own sessions
   ([OIDC Back-Channel Logout](https://openid.net/specs/openid-connect-backchannel-1_0.html)).

**Refresh token rotation with reuse detection.** For public clients, RFC 9700 requires refresh tokens to be
either sender-constrained or rotated. With rotation, every refresh returns a new refresh token and invalidates
the old one; if an **already-used** token is presented, the server "cannot determine which party submitted the
invalid refresh token" and revokes the active one, forcing re-authentication (RFC 9700, section 4.14.2).
Auth0 implements this as a **token family**: reuse of any earlier token invalidates the whole family
([Auth0 docs](https://auth0.com/docs/secure/tokens/refresh-tokens/refresh-token-rotation)).

```mermaid
sequenceDiagram
    participant C as Legitimate client
    participant X as Attacker with stolen RT1
    participant T as Token service
    participant R as Refresh store
    C->>T: refresh with RT1
    T->>R: CAS family F current RT1 to RT2, append RT1 to history
    R-->>T: ok
    T-->>C: new access token and RT2
    X->>T: refresh with RT1 (stolen copy)
    T->>R: CAS family F current RT1 to RT3
    R-->>T: fails, current is RT2 and RT1 is in history
    T->>R: revoke family F
    T->>T: audit event refresh_reuse, notify user
    T-->>X: 400 invalid_grant
    C->>T: refresh with RT2
    T-->>C: 400 invalid_grant, user must sign in again
```

Implementation notes:

- **The compare-and-set is the whole design.** The family row holds the hash of its one current token. A
  refresh is a single conditional update: "if `current_token_hash` = hash(RT1) and status is active, set it
  to hash(RT2)". Two concurrent refreshes with the same token cannot both succeed. The token carries its
  `family_id`, so the service can route to the right partition and home region (section 7.5) without a
  global index.
- **Only a genuine old token proves theft.** Revoke the family only when the presented token's hash matches
  an **earlier** generation in the family's history. A token that matches nothing, or fails its MAC, is
  rejected with `invalid_grant` and no revocation; otherwise anyone who learned a family ID could log users
  out by sending garbage.
- **Benign reuse exists.** A mobile app's refresh request succeeds on the server but the response is lost; the
  app retries with RT1 and is logged out. A design option (your choice, not part of RFC 9700) is a grace
  window: a retry of the **immediately previous** token within a few seconds, from the same client binding,
  is not treated as reuse. Because only hashes are stored, you cannot return the same RT2; instead issue
  RT3 and invalidate RT2 in the same compare-and-set. Keep the window very short and log it, because inside it
  a thief with RT1 is indistinguishable from the retrying client.
- **Expire on inactivity.** RFC 9700 says refresh tokens should expire if the client has been inactive for
  some time; combine with an absolute family lifetime.
- **Revoke on security events** by comparing `credential_version` on every refresh.

### 7.2 Signing keys and JWKS rotation

Every token is only as trustworthy as the private key that signed it. Use asymmetric algorithms (ES256 or
EdDSA, or RS256 for older consumers) so verifiers hold only public keys. Publish them as a JWK Set whose
`kid` lets a verifier choose the right key "during key rollover" ([RFC 7517](https://datatracker.ietf.org/doc/html/rfc7517)).

```mermaid
stateDiagram-v2
    [*] --> Pending: generate in KMS, publish in JWKS
    Pending --> Active: after every verifier has refetched the JWKS
    Active --> Retiring: newer key becomes active
    Retiring --> Retired: max token lifetime plus skew has passed
    Retired --> [*]: removed from JWKS, destroyed
    Active --> Compromised: suspected leak
    Compromised --> Retired: removed immediately, emergency rotation
```

**Scheduled rotation** (for example every 30–90 days):

1. Generate the new key and **publish it in the JWKS before using it**, and wait well beyond the verifiers'
   JWKS refresh interval (a day is a comfortable margin) so every verifier already has it, including ones that
   could not refetch for a while.
2. Switch signing to the new key. Tokens now carry the new `kid`.
3. Keep the old public key in the JWKS until every token it signed has expired (access-token lifetime plus
   clock-skew allowance; longer for ID tokens kept by clients).
4. Remove it.

**Verifier behavior** completes the protocol: cache the JWKS, and on an unknown `kid` refetch at most once per
short interval, so a flood of forged `kid` values cannot turn every verifier into a DoS client of the IdP.

**JWKS caching has two jobs that pull in opposite directions.** Static stability wants verifiers to keep
validating through an IdP outage (section 7.5), which argues for long caching. Compromise response wants a
removed key to stop being trusted quickly, which argues for short caching: a verifier that cached the JWKS for
24 hours keeps accepting tokens forged with a leaked key for up to 24 hours after you remove it. Resolve it
with a short refresh interval (minutes) plus **serve-stale-on-error** (keep using the last good JWKS when the
IdP cannot be reached), and a push channel, the same event bus as the revocation denylist in section 7.1,
that tells gateways and verifier libraries to distrust a `kid` immediately.

**Emergency rotation** is the scenario to rehearse. Distrusting a compromised key invalidates every access
token signed with it, as fast as that push reaches verifiers. Every active client then refreshes at once: if
our 5M active clients arrive within ~10 seconds instead of over 10 minutes, that is ~500K refreshes/s, about
60x the average rate. The refresh tokens themselves still work (they are opaque and checked in the database),
so users stay logged in if the token service survives the burst. Plan for it: client-side jittered retry,
admission control on `/token`, and a documented runbook.

**Where the private key lives.**

| Option | Latency per signature | Availability coupling | Key exposure |
| --- | --- | --- | --- |
| Sign every token inside an HSM or cloud KMS | Milliseconds plus a network hop; subject to service quotas | Token issuance depends on KMS availability | Key never leaves hardware |
| Private key wrapped by KMS, unwrapped into token-service memory at startup | Tens of microseconds | KMS needed only at startup and rotation | Key in process memory: protect hosts, rotate often |

**Decision:** wrapped keys in memory for OIDC/OAuth token signing (25K signatures/s at peak, low latency, no
per-token dependency), with short rotation periods and hardened, minimal token-service hosts; HSM-backed
signing for low-volume, long-lived trust anchors such as SAML signing certificates that customers pin.

### 7.3 Password storage and verification

- **Algorithm:** Argon2id, minimum m = 19 MiB, t = 2, p = 1 (or OWASP's equivalent trade-offs such as 12 MiB with
  t = 3); scrypt (N = 2¹⁷, r = 8, p = 1) where Argon2id is unavailable; bcrypt (work factor at least 10,
  72-byte input limit) only for legacy systems; PBKDF2-HMAC-SHA256 at 600,000 iterations where FIPS-140 is
  required
  ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)).
- **Store parameters with the hash** (the PHC string format does this) and **rehash on login** when parameters
  or algorithms are upgraded: the only moment you have the plaintext.
- **Pepper** (a secret key mixed into the hash, held in KMS rather than the database) adds defense in depth
  against database-only leaks; OWASP notes it cannot be changed without user passwords, so version it.
- **Policy per NIST SP 800-63B-4** (final, July 2025): at least 15 characters when the password is the only
  factor, at least 8 when used with MFA; no composition rules; no periodic forced rotation; check new
  passwords against a blocklist of common and compromised passwords; limit consecutive failed attempts to at
  most 100 per account ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)).
- **Breached-password screening without sending the password anywhere:** the Pwned Passwords range API takes
  only the first 5 hex characters of the SHA-1 hash and returns all suffixes with that prefix, a
  **k-anonymity** model, with optional padding so response sizes do not leak the prefix
  ([HIBP API](https://haveibeenpwned.com/API/v3)). At scale, host the dataset internally.
- **Isolate the verifier pool.** Run hashing on its own autoscaled workers with a bounded queue and a
  per-request deadline. When the queue is full, shed new password attempts (with a retry-after) rather than
  slowing token refresh, SSO and passkey logins, which do not hash.

### 7.4 MFA, passkeys and step-up

| Factor | Phishing-resistant? | Main weakness | Use |
| --- | --- | --- | --- |
| SMS / voice OTP | No | SIM swap, interception, real-time phishing; NIST SP 800-63B-4 lists PSTN out-of-band as "restricted" | Last-resort fallback only |
| TOTP app | No | Real-time phishing proxies relay the code | Baseline second factor |
| Push approval | No | MFA fatigue spam; mitigate with number matching | Workforce convenience |
| WebAuthn security key / passkey | **Yes** | Recovery when all devices are lost | Default for admins and workforce; offered to all consumers |

**Why WebAuthn resists phishing.** At registration the authenticator creates a key pair **scoped to the
relying party** (your domain); you store only the credential ID, the public key and a signature counter. At
login you send a random challenge; the authenticator signs it after local user verification, and the browser
includes the origin in the signed data, so a look-alike domain gets a signature that is useless for your site
([WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/), a W3C Recommendation since August 2026). A server
breach leaks no reusable secret.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Authenticator
    participant L as Login service
    participant D as Credential store
    B->>L: start passkey login
    L->>L: create random challenge, store with short TTL
    L-->>B: challenge, rpId example.com, allowed credential IDs
    B->>A: get assertion for rpId, challenge, origin
    A->>A: user verification by biometric or PIN
    A-->>B: signature over authenticator data and client data hash
    B->>L: credential ID, authenticator data, client data, signature
    L->>D: load public key and sign count
    L->>L: verify origin, rpId hash, challenge, UV flag, signature
    L->>D: update sign count and last used
    L-->>B: session established, amr includes hwk or swk
```

**Synced passkeys** (copied across a user's devices by the platform) trade some assurance for recoverability;
NIST's revision 4 explicitly accommodates syncable authenticators in a normative appendix, but forbids them at
its highest assurance level (AAL3) because their keys are exportable. **Device-bound keys** stay the choice for
administrators.

**Step-up.** Record how and when the user authenticated in the session (`auth_time`, `amr` for methods,
`acr` for assurance class, all defined in [OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html)).
An app that needs recent strong authentication for a sensitive action sends `max_age` and an `acr_values`
request; the IdP re-prompts only if the session does not satisfy it. OWASP's
[authentication guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)
also requires re-authentication before changing sensitive account details.

### 7.5 Availability: auth is tier-0

Ask the principal question directly: **what fails, and when, if the IdP is down?**

| Outage duration *d* (access-token TTL *T* = 10 min) | Still works | Fails |
| --- | --- | --- |
| *d* < *T* | Every request carrying a valid access token (APIs validate locally); apps with their own sessions | New logins, SSO into another app, signup, password reset |
| *d* ≈ *T* | Clients that refreshed just before the outage | Each client fails at its first refresh after its token expires: a rolling logout |
| *d* > *T* | Almost nothing user-facing; resource servers with cached JWKS | All user traffic that needs a fresh token; **service-to-service calls** whose client-credentials tokens expired |
| JWKS endpoint down (rest healthy) | Verifiers with cached keys | Newly started pods with an empty cache cannot validate anything |

The last row and the service-token row are the ones that turn an IdP incident into a company-wide outage.
Mitigations that follow from the table:

- **Static stability for verifiers.** Serve JWKS from a CDN, let verifiers keep using their last good copy
  when the IdP is unreachable (serve-stale-on-error, section 7.2), ship the current JWKS in sidecar or gateway
  config as a fallback for freshly started pods, and keep the previous and next keys published so caches stay
  valid across rotation.
- **Refresh early.** Clients and services refresh at ~50–75% of token lifetime with jitter, so a token in
  hand covers an outage of a quarter to half of its lifetime, and refresh storms are spread out.
- **Longer lifetimes for internal service tokens** where revocation matters less than availability, or
  workload identity (mTLS certificates) that does not depend on the IdP per call.
- **Keep the login path's dependency list short.** Nothing synchronous on the login path that is not itself
  tier-0: email marketing, analytics, recommendation, profile enrichment and even the risk engine's optional
  signals are asynchronous or fail open with a stricter fallback (for example, require MFA when the risk
  score is unavailable).
- **Degraded modes, decided in advance:** if the MFA push provider is down, allow TOTP and passkeys; if the
  breached-password service is down, skip the check and log it; if a customer's SAML IdP is down, that tenant's
  users cannot log in, and you cannot fix it, so status pages and per-connection health must make that clear.

**Multi-region.** Run the stateless services active-active in several regions behind latency-based routing.
State needs care:

| State | Consistency need | Approach |
| --- | --- | --- |
| Users, credentials | Read everywhere; writes rare but security-critical | Single-writer per tenant or user home region, async replicas elsewhere; security events (password change, lock, factor removal) also published as events and bump `credential_version` |
| SSO sessions | Read on every authorize; tolerate brief staleness | Region-local store replicated to others; revocations propagated as events |
| Refresh families | Linearizable compare-and-set per family | Each family is homed in the region that issued it; a refresh landing elsewhere is forwarded to the home region (a 70–150 ms cross-region round trip), and on home-region failure a controlled failover accepts a small reuse-detection gap |
| Signing keys | Same public keys everywhere | Per-region signing keys all published in one global JWKS, so a region can sign independently |

Keycloak's documented multi-cluster setup illustrates the cost: it stores session data in the shared
database and caches less, which Keycloak says can roughly double database CPU and write IOPS
([Keycloak high availability](https://www.keycloak.org/high-availability/introduction)). See
[multi-region and cells](../patterns/multi-region-cells.md) for the general pattern, and put large enterprise
tenants in their own cells so one tenant's federation storm cannot hurt others.

**Latency budget for an interactive password login** (server side, illustrative):

| Step | Budget |
| --- | --- |
| Edge, TLS, rate-limit check | 10 ms |
| Session and tenant lookup (cache) | 5 ms |
| Risk checks (IP reputation, velocity, breached-credential lookup) | 20 ms |
| User and credential read | 5 ms |
| Argon2id verification | 50 ms |
| MFA verify (TOTP) or WebAuthn signature check | 5 ms |
| Session write, code issue, audit enqueue | 15 ms |
| **Total** | **~110 ms**, leaving margin under the 300 ms target |

### 7.6 Credential stuffing and rate limiting

Credential stuffing replays username and password pairs leaked from other sites. It is distributed across
many IPs, uses valid-looking traffic, and succeeds on whatever fraction of users reuse passwords. Defense is
layered, ordered by cost so cheap checks run before the expensive hash:

```mermaid
flowchart LR
    REQ["Login attempt"] --> L1["Edge: per-IP and per-ASN limits,<br/>TLS and HTTP fingerprints"]
    L1 --> L2["Bot signals and CAPTCHA<br/>only when suspicious"]
    L2 --> L3["Per-account and per-device<br/>velocity limits"]
    L3 --> L4["Known-breached credential pair<br/>screening"]
    L4 --> L5["Argon2id verify<br/>isolated pool"]
    L5 --> L6["Risk-based MFA<br/>new device, new country"]
    L6 --> OK["Session"]
```

- **Limits on several keys at once**: per IP, per subnet or ASN, per account, per device fingerprint, and a
  global failed-login ratio that triggers stricter mode during an attack. The
  [rate limiter case study](rate-limiter.md) and [rate limiting](../building-blocks/rate-limiting.md) cover
  the algorithms; the [rate limiter lab](../labs/rate-limiter.md) lets you see how bursty attackers behave
  under each.
- **MFA is the strongest control**, and OWASP's
  [credential stuffing cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html)
  recommends it first; CAPTCHA, IP intelligence, device and connection fingerprinting (JA3-style), multi-step
  login and breached-password checks are supplementary, because each is individually bypassable.
- **Do not leak which part was wrong.** Return the same generic message and take the same time for unknown
  user, wrong password and locked account, per the
  [OWASP authentication cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html).
  Timing matters: if unknown users skip the hash, attackers can enumerate accounts by latency, so hash against
  a dummy value.
- **Lockout is a weapon too.** Hard lockouts let attackers lock out every user they can name. Prefer
  progressive delays, step-up challenges and per-account limits that throttle the attacker's IPs rather than
  the account itself.
- **Notify** users of a correct password followed by a failed MFA check: that combination means their password
  is known.

### 7.7 Enterprise SSO: SAML and OIDC federation

Enterprise customers want their employees to log in with their own IdP. Your service becomes a **broker**:
a relying party (SAML service provider or OIDC client) to each customer's IdP, and an IdP to your own apps.

```mermaid
sequenceDiagram
    participant B as Employee browser
    participant L as Your IdP (broker)
    participant C as Customer IdP
    participant A as Your app
    B->>A: open app
    A-->>B: redirect to /authorize
    B->>L: /authorize, enters alice@acme.com
    L->>L: home realm discovery, acme.com maps to SAML connection
    L-->>B: SAML AuthnRequest (redirect binding), ID r-91
    B->>C: AuthnRequest
    C->>C: employee authenticates with corporate MFA
    C-->>B: auto-POST signed SAML Response to /saml/acme/acs
    B->>L: SAML Response
    L->>L: validate signature, Issuer, Audience, Recipient, InResponseTo r-91, NotOnOrAfter, replay cache
    L->>L: map NameID to user, JIT provision if allowed, create SSO session
    L-->>B: redirect to app with authorization code
```

**SAML is XML with signatures, and that is where it breaks.** The classic attack is **XML Signature
Wrapping**: the attacker moves the signed assertion and inserts an unsigned one that the application logic
reads, while signature verification still passes on the original element. A USENIX Security 2012 study found
critical XSW vulnerabilities in **11 of 14** SAML frameworks it analyzed
([Somorovsky et al.](https://www.usenix.org/conference/usenixsecurity12/technical-sessions/presentation/somorovsky)).
Rules:

- Use a maintained, hardened SAML library; never parse assertions with ad hoc XPath.
- Verify that the element you **consume** is exactly the element whose signature you verified, and that the
  signature covers the assertion (or the whole response) with an expected algorithm and the connection's
  pinned certificate.
- Check `Audience`, `Recipient`, `Destination`, `InResponseTo` (against outstanding request IDs),
  `NotBefore`/`NotOnOrAfter` with small skew, and keep a replay cache of assertion IDs until they expire.
- Treat IdP-initiated SSO (no `InResponseTo`) as higher risk and allow it only per connection.
- Keep the pending `/authorize` transaction (client, PKCE challenge, `state`) server-side, keyed by the
  AuthnRequest ID or `RelayState`. The SAML Response arrives as a cross-site POST, so a `SameSite=Lax` cookie
  is not sent with it; an implementation that depends on that cookie breaks or gets weakened to
  `SameSite=None`.

**Account linking is a security decision.** If a federated login arrives with `alice@acme.com`, do not
silently merge it with an existing local account of the same email unless the connection is verified to own
that domain. Key federated identities by (connection, external subject), as in the data model, never by email
alone. OIDC's `sub` is unique and never reassigned within an issuer
([OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html)); email addresses are reassigned. The
2023 Okta intrusions in section 7.8 show the attack: an attacker-controlled IdP asserted usernames that
matched real users in the target organization and signed in as them.

**Per-tenant blast radius.** Each connection has its own certificates, metadata refresh and health. A
customer rotating their signing certificate without telling you breaks only their tenant; alert per
connection and support publishing two certificates during their rotation.

### 7.8 Account recovery: the weakest link

Every strong factor is only as strong as the path that replaces it. If a user with a passkey can recover the
account with an SMS code, the account's real security is SMS. Attackers know this. In 2023, Okta reported a
campaign in which callers social-engineered customers' IT service desks into **resetting MFA for highly
privileged users**, then used super-administrator access to add an attacker-controlled identity provider and
impersonate users ([Okta Security](https://sec.okta.com/articles/2023/08/cross-tenant-impersonation-prevention-and-detection)).

Design rules:

- **Recovery requires at least the assurance of login.** Prefer a second registered passkey, recovery codes
  generated at enrollment, or a verified backup factor. Make users register two strong factors.
- **Reset links and codes** are random, single-use, short-lived, stored hashed, and the account changes only
  when a valid token is presented; respond identically whether or not the account exists, and do not lock
  accounts in response to reset requests
  ([OWASP Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)).
- **Cooling-off for risky recovery.** When recovery replaces all factors, delay sensitive actions (payouts,
  admin rights, changing the email) for a period and notify every known channel, so the real owner can
  intervene.
- **After recovery, revoke everything**: bump `credential_version`, which ends sessions and refresh families.
- **Help-desk recovery for admins** needs verification that a voice caller cannot fake (manager approval,
  video verification against an ID, in-person), dual control, and alerts on every factor reset of a
  privileged account. Okta's recommendations include phishing-resistant factors for enrollment and recovery,
  and alerting on MFA resets and identity-provider changes.

### 7.9 Audit logging

Every authentication event is a security record: login success and failure (with reason category, not the
password), MFA challenges and results, factor enrollment and removal, recovery, session and token revocation,
refresh-token reuse, admin changes to policies, clients, connections and keys. Each event carries actor, tenant,
subject, client, IP, ASN, device, user agent, `sid` and `jti` where relevant, and outcome. Ship them through
a dedicated pipeline (no sampling, no dropping) into write-once storage with a search index, with access to the
audit log itself audited. These events also feed the risk engine (velocity, impossible travel) and customers'
own SIEMs through an export API. The general requirements are in [security architecture](../operations/security.md);
the [logging platform](logging-platform.md) explains why audit logs must not share the best-effort
application-log pipeline.

## 8. Scaling and evolution

| Stage | Scale | Architecture | What breaks first |
| --- | --- | --- | --- |
| v1 | One product, 100K users | Off-the-shelf IdP (Keycloak or a SaaS IdP) in one region, PostgreSQL, password + TOTP, JWT access tokens | Long-lived tokens with no revocation story; password reset as the only recovery; no stuffing defense |
| v2 | 10M users, dozens of apps | Multi-AZ, cached sessions, refresh rotation with reuse detection, JWKS on CDN, isolated hashing pool, bot defense, passkeys, enterprise SAML connections | Refresh-token write load, credential-stuffing waves, per-tenant federation issues, single-region dependency |
| v3 | 100M users, 5,000 enterprise tenants | Active-active regions with homed refresh families, per-region signing keys, tenant cells for large customers, step-up policies, risk engine, back-channel logout, audit export | Cross-region consistency for security events, emergency key-rotation storms, recovery fraud, organizational: every product team wants custom login flows |

The first real breakage is almost never throughput. It is a **security incident through the weakest path**
(a leaked long-lived token, a stuffing wave, a recovery bypass) that forces the revocation, rate-limiting and
recovery machinery to exist.

## 9. Failure modes and mitigations

| Failure | Impact | Detection | Mitigation |
| --- | --- | --- | --- |
| IdP region down | Logins and refreshes fail in that region | Synthetic logins per region | Active-active; route to healthy region; homed refresh families fail over under a runbook |
| Whole IdP down longer than access TTL | Rolling logout, service-to-service failures | Token error rates across the fleet | Early refresh, longer internal service tokens, static JWKS fallback, short dependency list |
| Credential-stuffing wave | Hashing pool saturated, real users slowed, account takeovers | Failed-login ratio, attempts per IP/ASN, breached-pair hits | Layered limits before hashing, isolated pool with shedding, risk-based MFA, user notifications |
| Signing key leaked | Forged tokens for any user | Key access anomalies, tokens with unexpected `kid` or claims | Emergency rotation, pushed `kid` distrust to verifiers (do not wait for JWKS caches to expire), refresh storm admission control, audit of all tokens signed in the window |
| JWKS cache poisoning or unknown-`kid` flood | Verifiers hammer the IdP | JWKS request rate | Rate-limited refetch on unknown `kid`, CDN, pinned issuer URL |
| Refresh-token theft | Persistent access | Reuse detections | Rotation with family revocation, sender-constrained tokens, inactivity expiry |
| SAML signature wrapping or replay | Login as any user of a tenant | Assertion validation failures, replay-cache hits | Hardened library, strict checks, replay cache, IdP-initiated SSO off by default |
| Recovery social engineering | Takeover of privileged accounts | Factor resets on admins, new IdP connections | Phishing-resistant recovery, dual control, cooling-off, alerts |
| Customer IdP outage or certificate rotation | One tenant cannot log in | Per-connection error rate | Per-connection health, dual certificates, tenant-facing status |
| Lockout abuse | Attackers lock out real users | Lockout counts by IP | Progressive delays instead of hard lockout; throttle sources, not accounts |
| Clock skew between IdP and verifiers | Valid tokens rejected or expired ones accepted | `nbf`/`exp` rejection rates | NTP monitoring, small skew allowance (seconds), see [time and clocks](../distributed/time-clocks.md) |
| Audit pipeline backlog | Delayed detection, compliance gap | Pipeline lag | Durable buffer; block admin actions rather than drop their audit events |

## 10. Trade-offs and alternatives

| Decision | Chosen | Alternative | When to switch |
| --- | --- | --- | --- |
| Access token format | Short-lived signed JWT | Opaque token + introspection | Low-volume, high-risk APIs, or when you must revoke instantly |
| Browser session | Opaque IdP cookie + server-side session | Tokens in browser storage | Never store refresh tokens in JavaScript-accessible storage for first-party web; use a backend-for-frontend, as [RFC 10017](https://www.rfc-editor.org/rfc/rfc10017) (browser-based apps, 2026) describes |
| Refresh protection | Rotation with reuse detection | Sender-constrained (DPoP, mTLS) | Add DPoP for high-value clients; it protects access tokens too |
| Key custody | KMS-wrapped keys in memory, frequent rotation | Per-token HSM signing | Low token volume or regulatory mandate |
| Password hashing | Argon2id at OWASP minimums, isolated pool | bcrypt or PBKDF2 | Legacy compatibility or FIPS requirements |
| MFA default | Passkeys offered to all, required for admins | TOTP everywhere | When device support is lacking for your user base |
| Multi-region | Active-active, homed refresh families | Active-passive | Small installs where a regional failover of minutes is acceptable |
| Build vs buy | Build at 100M users with 5,000 federated tenants | Okta, Auth0, Entra ID, Cognito, or self-hosted Keycloak | Almost always buy or self-host first; build only when scale, cost or control requirements dominate |

!!! tip "Principal's lens"
    - **Authentication is a dependency of everything, so design its failure first.** Write down what breaks
      at 1, 10 and 60 minutes of IdP outage, and make every team's service survive at least the first row.
      Static stability (cached keys, tokens refreshed early) is cheaper than five nines.
    - **Revocation is the real requirement behind every token decision.** "Stateless" is an availability
      feature that you pay for with a revocation window; size that window per risk class instead of picking
      one TTL for everything.
    - **Your security is your weakest recovery path.** Passkeys are wasted if SMS can replace them. Audit the
      recovery and help-desk flows with the same rigor as the login flow, because attackers do.
    - **Make the expensive operation affordable under attack.** Slow hashing is correct and turns into a DoS
      lever unless cheap filters run first and hashing has its own bulkhead.
    - **Buy before you build, and stay on standards either way.** OIDC, OAuth and SAML let you swap
      providers; custom token formats and proprietary SDKs lock in the most security-critical component you
      own.

## 11. Interview follow-ups

??? question "A user clicks 'log out everywhere.' How long until all their access is gone?"
    The IdP session and every refresh family are revoked immediately, so no new tokens can be minted. Access
    tokens already issued remain valid until they expire, at most one TTL (10 minutes here). If that is too
    long, publish a revocation event (subject and timestamp) that gateways use to reject earlier tokens,
    require introspection on high-risk APIs, and send back-channel logout to apps so they end their own
    sessions.

??? question "Why rotate refresh tokens at all if you can revoke them?"
    Revocation needs someone to notice the theft. Rotation turns theft into a detectable event: the attacker
    and the legitimate client both hold the same token, and whichever uses it second presents an
    already-used token. The server cannot tell who is legitimate, so it revokes the family and forces
    re-authentication (RFC 9700, section 4.14.2). The cost is a strongly consistent compare-and-set on every
    refresh.

??? question "Your IdP is down for 30 minutes. What breaks?"
    Immediately: new logins, SSO into new apps, signups, resets. After the access-token TTL (10 minutes),
    users fail progressively as clients cannot refresh, and services whose client-credentials tokens expire
    start failing calls to each other. APIs keep validating tokens they already have, using cached JWKS. Early
    refresh, longer service-token lifetimes, JWKS fallbacks and a short login dependency list all reduce
    the impact.

??? question "How do you rotate signing keys without logging anyone out?"
    Publish the new public key in the JWKS first and wait longer than any verifier's cache lifetime; then
    start signing with it; keep the old public key until every token it signed has expired; then remove it.
    Verifiers select keys by `kid` and refetch the JWKS on an unknown `kid`, rate-limited. Emergency rotation
    skips the overlap, pushes "distrust this `kid`" to verifiers rather than waiting for their caches to
    expire, and accepts a refresh storm.

??? question "Credential stuffing is hitting you at 50,000 attempts per second. Walk through the defense."
    Shed at the edge first: per-IP, per-ASN and fingerprint limits and bot signals, which cost microseconds.
    Then per-account velocity limits and breached-pair screening. Only survivors reach Argon2id, which runs in
    an isolated pool with a bounded queue so token refreshes and passkey logins are unaffected. Successful
    passwords from risky contexts get an MFA challenge; correct-password-failed-MFA triggers a user
    notification. Keep responses uniform in content and timing to prevent account enumeration.

??? question "Why are passkeys phishing-resistant when TOTP is not?"
    A TOTP code is a bearer secret the user types anywhere, so a real-time proxy on a look-alike domain can
    relay it. A WebAuthn signature covers a server challenge and the origin the browser actually visited,
    using a key scoped to your relying-party ID; a signature produced on the phishing domain does not verify
    for your site, and the server stores only public keys.

??? question "How do you support customers who want to use their own Okta or Entra ID?"
    Broker federation: per-tenant SAML or OIDC connections, home realm discovery by email domain, strict
    assertion validation (signature on the consumed element, audience, recipient, `InResponseTo`, time
    bounds, replay cache), identities keyed by (connection, external subject), and just-in-time provisioning
    or directory sync. Monitor each connection separately, because their outages and certificate rotations
    are now your login incidents.

??? question "Where should fine-grained permissions live: in the token or elsewhere?"
    Put identity and coarse scopes in the access token; keep fine-grained, object-level permissions in an
    authorization service that services query (with caching). Permissions in tokens make tokens large, stale
    for their whole lifetime and impossible to revoke individually. See the
    [authorization service](authorization-service.md) and [Zanzibar](../papers/zanzibar.md).

## References

- IETF — [RFC 6749: The OAuth 2.0 Authorization Framework](https://datatracker.ietf.org/doc/html/rfc6749) (2012); [RFC 7636: PKCE](https://datatracker.ietf.org/doc/html/rfc7636) (2015); [RFC 9700: OAuth 2.0 Security Best Current Practice](https://datatracker.ietf.org/doc/html/rfc9700) (2025); [RFC 10017: OAuth 2.0 for Browser-Based Applications](https://www.rfc-editor.org/rfc/rfc10017) (2026); [RFC 7517: JSON Web Key](https://datatracker.ietf.org/doc/html/rfc7517); [RFC 9068: JWT Profile for OAuth 2.0 Access Tokens](https://datatracker.ietf.org/doc/html/rfc9068); [RFC 7009: Token Revocation](https://datatracker.ietf.org/doc/html/rfc7009); [RFC 7662: Token Introspection](https://datatracker.ietf.org/doc/html/rfc7662); [RFC 9449: DPoP](https://datatracker.ietf.org/doc/html/rfc9449).
- OpenID Foundation — [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html); [Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html).
- OASIS — [SAML 2.0 Assertions and Protocols (core)](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf) (2005).
- W3C — [Web Authentication Level 3](https://www.w3.org/TR/webauthn-3/).
- NIST — [SP 800-63B-4: Authentication and Authenticator Management](https://pages.nist.gov/800-63-4/sp800-63b.html) ([publication record](https://csrc.nist.gov/pubs/sp/800/63/b/4/final)).
- OWASP Cheat Sheets — [Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), [Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [Credential Stuffing Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html), [Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html).
- J. Somorovsky et al., [On Breaking SAML: Be Whoever You Want to Be](https://www.usenix.org/conference/usenixsecurity12/technical-sessions/presentation/somorovsky), USENIX Security 2012.
- Okta Security — [Cross-Tenant Impersonation: Prevention and Detection](https://sec.okta.com/articles/2023/08/cross-tenant-impersonation-prevention-and-detection) (2023).
- Auth0 docs — [Refresh token rotation](https://auth0.com/docs/secure/tokens/refresh-tokens/refresh-token-rotation).
- Have I Been Pwned — [API v3, Pwned Passwords range search](https://haveibeenpwned.com/API/v3).
- Keycloak — [High availability overview](https://www.keycloak.org/high-availability/introduction).

**Related pages on this site:** [Security architecture](../operations/security.md) ·
[Authorization service](authorization-service.md) · [Zanzibar](../papers/zanzibar.md) ·
[Rate limiting](../building-blocks/rate-limiting.md) · [Distributed rate limiter](rate-limiter.md) ·
[Multi-region and cells](../patterns/multi-region-cells.md) · [Multi-tenancy](../patterns/multi-tenancy.md) ·
[Resilience patterns](../patterns/resilience.md) · [API gateway, discovery and mesh](../building-blocks/gateway-discovery.md) ·
[Availability and SLOs](../foundations/availability-slos.md) · [Rate limiter lab](../labs/rate-limiter.md) · [Availability lab](../labs/availability.md)
