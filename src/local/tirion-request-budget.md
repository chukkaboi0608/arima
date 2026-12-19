# Tirion request budget

ARIMA reserves provider attempts before dispatch. A provider attempt is an HTTP send or reported transport attempt. A Tirion model-request limit constrains logical model steps, which can contain multiple transport attempts.

## Offline evidence

The installed Tirion version was `0.4.0.980+ed94bc524628`. A loopback Google endpoint served synthetic replies and recorded the number of HTTP sends. The fixture used no real provider credential.

| Fixture | HTTP sends | Model steps | Reported session attempts |
|---|---:|---:|---:|
| First send HTTP 503, default transport retries | 2 | 1 | 2 |
| First connection dropped, default transport retries | 2 | 1 | 2 |
| HTTP 503 with transport retries disabled | 1 | 0 | 1 |
| Connection drop with transport retries disabled | 1 | 0 | 1 |
| Invalid reply with schema repair disabled | 1 | 1 | 1 |
| Invalid reply followed by a separately enabled schema repair | 2 | 2 | 2 |
| Valid structured reply with retries disabled | 1 | 1 | 1 |

The 503 and dropped-connection retry receipts linked both attempts to logical request 1. Their retry reasons were `server5xx` and `stream_reconnect`. The schema-repair control advanced to logical request 2. Its final-turn usage reported one attempt, while session usage reported two. This is why a fresh isolated production M2 role accounts for the whole session once.

The historical investigation reserved one attempt and reported two. The ledger retained both and blocked the stage. The retained live evidence establishes the overrun. Its exact transport trigger and billed usage remain unknown.

## Effective policy

Under the dedicated User-scope `[provider_profiles.google]` table, above its authentication subtable:

```toml
request_max_retries = 0
stream_reconnect_max_retries_without_progress = 0
stream_connect_failure_retry_window_ms = 0
capacity_retry_window_ms = 0
```

Strict validation and the redacted effective config dump on the installed version confirmed the zero settings. Production M2 model stages require the pinned release and verified retry settings before launch. Each stage starts an isolated session with one logical model request, zero schema repairs, the pinned output token limit, and all tools denied. The broker records reported usage before rejecting over-budget results. A recorded overrun blocks subsequent dispatch for that mission. Unresolved usage remains conservatively reserved.

[Tirion provider retry and connection pooling](https://www.tirioncode.com/reference/models/retries-and-pooling/)
