# SDA Download UI — Bulk Download Architecture

**Status:** Proposed implementation.
**Companion to:** *Bulk Dataset Download — Decision Meeting Document*.

---

## 1. Context

### 1.1 What we have today

A Next.js proxy in front of the SDA Data Out API that handles session-cookie auth, attaches the Crypt4GH public key to upstream calls, stitches header + content, and supports `Range`/`If-Range` on a stable per-file ETag.

```mermaid
flowchart LR
    B[Browser] -- cookie --> P[Next.js proxy<br/>/api/files/&#123;id&#125;]
    P -- bearer + public key --> S[SDA Data Out API]
    S -- header + content --> P
    P -- bytes --> B
```

### 1.2 What we are adding

A **bulk download** path: one click delivers a whole dataset (or a selected subset) as a single resumable file, with folder structure preserved, no new install, reusing the existing session and key model.

### 1.3 Where this sits

This is a **server-side variant of Option B** in the decision document — zero-install, one-click, no Service Worker. Not a replacement for Option A (`sda-cli`) for multi-day unattended transfers.

---

## 2. Goals and non-goals

**Goals:** one-click bulk download, folder structure preserved, resumable, no new install, reuses existing auth + key, no new persistent server state.

**Non-goals:** unattended multi-day transfers, compression, plaintext re-encryption, intra-stream parallelism.

---

## 3. Working assumptions

1. **Header length stability.** `Content-Length` of `GET /files/{id}/header` is constant per `(fileId, key)`. Header *bytes* may vary.
2. **Header reuse within an emit.** Once a header is fetched in a request, we splice content onto those bytes; we never resume mid-header.
3. **Content stability.** `/content` is byte-stable with `Range` + stable ETag (spec).
4. **Session lifetime** covers the whole transfer.
5. **One concurrent bulk download per user.**
6. **Dataset immutability** for a given `datasetId` (spec).

---

## 4. The proposed architecture

New route:

```
POST /api/datasets/{datasetId}/download-selection   body: {"fileIds": [...]}
GET  /api/datasets/{datasetId}/download.tar[?selection=<token>]
HEAD /api/datasets/{datasetId}/download.tar[?selection=<token>]
```

Without `selection` the archive contains the whole dataset. A selection is
never sent as fileIds in the URL (see §4.7); it is first exchanged for a
signed selection token.

Streams a **deterministic, store-only POSIX TAR (PAX/USTAR)** containing the dataset's `.c4gh` files at their original `filePath`s.

### 4.1 Component view

```mermaid
flowchart TB
    subgraph Browser
        DD["DatasetDetails: Download dataset"]
        DF["DatasetFiles: Download selected as TAR"]
        DM[Browser download manager<br/>pause / resume / save]
        DD --> DM
        DF --> DM
    end

    subgraph "Next.js (Node runtime)"
        R["/api/datasets/&#123;id&#125;/download.tar"]
        MB["Manifest builder (HEAD only)"]
        RP[Region planner]
        TS[TAR streamer<br/>Node Readable]
        R --> MB --> RP --> TS
    end

    subgraph "SDA Data Out API"
        HH["HEAD /files/&#123;id&#125;/header"]
        HC["HEAD /files/&#123;id&#125;/content"]
        GH["GET /files/&#123;id&#125;/header"]
        GC["GET /files/&#123;id&#125;/content"]
    end

    DM -- cookie + Range/If-Range --> R
    TS -- bytes --> DM
    MB -- bearer + key --> HH
    MB -- bearer --> HC
    TS -- bearer + key, lazy --> GH
    TS -- bearer + Range --> GC
```

### 4.2 Why TAR

Store-only TAR has no trailing index, so byte offsets are a pure function of the manifest — making `Range` resume safe and deterministic. ZIP's central directory at the end makes mid-stream resume effectively impossible.

### 4.3 The resume invariant

For any byte offset `N`:

- **Static regions** (PAX/USTAR blocks, padding, trailer): deterministic from the manifest.
- **Content bytes**: upstream-stable per Assumption 3.
- **Header bytes**: length-stable per Assumption 1; pinned within a request per Assumption 2.

The ETag (§5.4) binds the inputs; any change flips it and forces a clean 200.

### 4.4 Archive layout

```mermaid
flowchart LR
    PAX["paxBlock?<br/>(optional, k*512)"] --> UB["ustarBlock<br/>(512)"]
    UB --> CH["c4ghHeader<br/>(headerLen)"]
    CH --> CC["c4ghContent<br/>(contentLen)"]
    CC --> P["padding<br/>(to 512)"]
```

```
archive := entry[0] | entry[1] | … | entry[N-1] | TRAILER(1024 zero bytes)
```

Entries sorted by `filePath` (byte-lexicographic). No directory entries. Fixed `mode=0644`, `uid=gid=0`, `mtime=dataset.date`.

### 4.5 Response headers

| Header                | Value                                       |
| --------------------- | ------------------------------------------- |
| `Content-Type`        | `application/x-tar`                         |
| `Content-Disposition` | `attachment; filename="<datasetId>.tar"…`   |
| `Content-Length`      | precomputed total                           |
| `Accept-Ranges`       | `bytes`                                     |
| `ETag`                | sha256 over manifest + key + layout version |
| `Cache-Control`       | `no-store`                                  |

### 4.6 Resume protocol

Standard HTTP — browser download managers and `curl -C -` already speak it. Ranges that land mid-header are refused and we fall through to a full 200.

### 4.7 Selections of any size (selection tokens)

Passing selected fileIds as `?fileIds=<csv>` capped selections at ~200
files because common reverse proxies reject request lines above ~8 KB.
Instead, selecting files is a two-step exchange that keeps the download
itself a plain GET (so the browser download manager, pause/resume and
`Range`/`If-Range` keep working):

```mermaid
sequenceDiagram
    participant B as Browser
    participant N as Next.js
    participant S as SDA API
    B->>N: POST .../download-selection {"fileIds": [...]} (same-origin JSON)
    N->>S: list dataset files (user's token)
    N-->>B: {"url": ".../download.tar?selection=<jwt>"}
    B->>N: GET .../download.tar?selection=<jwt> (native download)
    N->>N: verify token (sub, dataset, exp, file-list digest)
    N->>S: HEAD/GET per selected file
```

**Token contents.** An HS256 JWT with `iss=sda-download-ui`,
`sub=<OIDC subject>`, `aud=tar-selection:<datasetId>`, `iat`, `exp`
(24 h), `n` (number of files in the dataset), `fl` (digest of the
ordered file list) and `sel`: a deflate-compressed bitmap over the
dataset's files in TAR order. No fileIds or paths are in the token.
Contiguous selections compress to a few dozen bytes regardless of size
(60 000 of 100 000 files: < 200 characters); the worst case, a random
scatter, is about `N/4.4` characters of token for a dataset of `N`
files, so only a random pick-and-choose over more than ~35 000 files
would approach an 8 KB request line.

**Signing key.** Derived from the NextAuth secret
(`nextAuthSecretPath`) with HKDF-SHA256 and a dedicated info label, so
no new secret has to be configured and the key cannot be confused with
the session cookie encryption key. Rotating the NextAuth secret
invalidates outstanding selection tokens (and sessions).

**Protection of the POST.** Only same-origin requests are accepted:
`Origin` must equal the origin of `nextAuthUrl` and `Sec-Fetch-Site`, if
sent, must be `same-origin`. The body must be `application/json`, which
a cross-site `<form>` cannot send and a cross-site `fetch` cannot send
without a CORS preflight that the app never approves. The session cookie
is `SameSite=Lax`. Bodies above 16 MiB are rejected (413).

**Verification on GET.** The token must be validly signed, unexpired,
for this dataset and for the signed-in user (`sub`), otherwise 400
(invalid/expired) or 403 (other user). If the dataset's file list
changed since the token was minted (`n`/`fl` mismatch) the GET fails
with 409 rather than archiving a shifted selection.

**Replay window.** The token is not a credential: it only names a
selection. Using it still requires the same user's session cookie, and
the backend still authorizes every file with that user's access token.
The 24 h lifetime is therefore chosen to let browser-driven resume of
long downloads work; the session lifetime is the effective bound.

---

## 5. Data flow

### 5.1 Happy path

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Next.js route
    participant M as Manifest builder
    participant S as SDA API

    B->>N: GET .../download.tar
    N->>M: build manifest
    par 32 workers
        M->>S: HEAD /header (per file)
        M->>S: HEAD /content (per file)
    end
    S-->>M: lengths + content ETags
    M-->>N: plan, ETag, totalLen
    N-->>B: 200 + ETag + Content-Length

    loop per entry
        N-->>B: paxBlock? + ustarBlock
        N->>S: GET /header (lazy)
        S-->>N: header bytes (cache + emit)
        N->>S: GET /content (stream)
        S-->>N: content stream
        N-->>B: content bytes
        N-->>B: padding zeros
    end
    N-->>B: TRAILER + EOF
```

### 5.2 Resume path

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Next.js route
    participant M as Manifest builder
    participant S as SDA API

    B->>N: GET Range: bytes=N-<br/>If-Range: <etag>
    N->>M: rebuild manifest
    M->>S: HEAD /header + /content
    S-->>M: same lengths + ETags
    M-->>N: same ETag

    alt ETag matches and N is in a content region
        N-->>B: 206 + Content-Range
        N->>S: GET /content with Range: bytes=within-…
        S-->>N: partial content stream
        N-->>B: bytes
    else N falls inside a header region
        N-->>B: 200 full body (refuse range)
    else ETag mismatch
        N-->>B: 200 full body
    end
```

### 5.3 Manifest build

Concurrent (default 32) `HEAD /header` + `HEAD /content` per file. From the results we precompute `plan[i]`, prefix sums `entryStart[i]`, `totalLen`, and the ETag.

### 5.4 ETag

```
sha256(
  "sda-tar-v1\n" + pemChecksum + "\n" +
  for each entry: fileId \t contentEtag \t filePath \n
)
```

Header *bytes* are deliberately excluded — only their length matters (Assumption 1). The ETag is stable across process restarts.

### 5.5 Streamer state

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> DrainContent: active reader & bytes left
    Idle --> CheckEnd: no reader
    CheckEnd --> EOF: pos >= end
    CheckEnd --> EmitStatic: region is static
    CheckEnd --> OpenContent: region is content
    EmitStatic --> Idle: push chunk, advance
    OpenContent --> DrainContent: reader opened
    DrainContent --> Idle: push chunk; if region drained, advance
    EOF --> [*]
```

### 5.6 Lazy header fetching

Headers fetched on first emit, verified against the `HEAD` length, cached per entry for the lifetime of the request.

### 5.7 Memory and concurrency

- ~2 KB per file for tar planning; ~124 B per touched header; ~1.2 MB total for a 10k-file pass.
- Pre-stream: 32 concurrent HEADs.
- Stream-time: one content read at a time.

---

## 6. Trade-offs and known limits

- **Pre-stream latency** is paid on every resume; HEAD-only build keeps it to single-digit seconds even for huge datasets. Manifest caching is a future option.
- **Tab lifecycle:** pause/resume in the download manager works; closing the browser entirely is browser-specific. Power users use `curl -C -`.
- **No selection cap:** selections travel as a compressed, signed token (§4.7), so neither selections nor whole datasets are capped. Pre-stream latency grows linearly with the number of files (32 concurrent probes).
- **No intra-stream parallelism:** single serial stream by design.
- **Resume identity:** changes to file set, ordering, content ETag, or `pemChecksum` invalidate resume (clean 200). Header byte drift does not.
- **Header length stability** is the only load-bearing backend assumption; violation is detected and surfaced as 502.

---

## 7. Comparison with the other options

```mermaid
flowchart TB
    Q1{Selection size?} -- "30-50 files" --> C[Option C: per-file clicks]
    Q1 -- "large / full" --> Q2{Unattended<br/>hours or days?}
    Q2 -- yes --> A[Option A: sda-cli]
    Q2 -- no --> Q3{Install allowed?}
    Q3 -- yes --> T["This proposal:<br/>TAR route"]
    Q3 -- no --> Bopt[Option B: browser-only]
```

| Aspect                     | This proposal (TAR)             | Option A (sda-cli)       | Option B (browser)            | Option C (per-file clicks) |
| -------------------------- | ------------------------------- | ------------------------ | ----------------------------- | -------------------------- |
| Best for                   | Full dataset / large selection  | Full dataset, unattended | Full dataset, no install      | 30–50 files                |
| Install required           | None                            | `sda-cli`                | None                          | None                       |
| Output                     | One `.tar`                      | Native folder tree       | Folder (Chromium) / `.zip`    | Files in Downloads         |
| Folder structure preserved | Yes (inside TAR)                | Yes                      | Yes                           | No                         |
| Whole-archive resume       | Yes                             | n/a                      | No                            | n/a                        |
| Tab lifecycle              | Pause/resume OK; close brittle  | Browser can close        | Tab must stay open            | Tab must stay open         |
| Multi-day unattended       | No                              | Yes                      | No                            | No                         |
| New backend deps           | None                            | None                     | None                          | Service Worker             |

The TAR route's sweet spot: a few hundred to a few thousand files, one resumable download, zero install.

---

## 8. UI integration

Both entry points end in a plain `<a download>` navigation — no client-side download machinery. The selection button first POSTs the selection to obtain the token URL (§4.7).

```mermaid
flowchart LR
    subgraph DatasetDetails
        BD["Download dataset"]
    end
    subgraph DatasetFiles
        BS["Download selected as TAR"]
    end
    BD --> URL1["/api/datasets/&#123;id&#125;/download.tar"]
    BS -- "POST download-selection" --> URL2["/api/datasets/&#123;id&#125;/download.tar?selection=&lt;token&gt;"]
```

Both buttons disabled with explanatory `title` when no public key is configured. Selection button disabled when nothing is selected, and while the selection is being exchanged for a token.

Docs/tooltips should mention browser pause/resume, `curl -C -` for power users, and the `sda-cli` path for huge unattended transfers.

---

## 9. Backend prerequisites

| Requirement                                       | Status                  |
| ------------------------------------------------- | ----------------------- |
| Per-file `/header` and `/content`                 | already used            |
| `Range` + `ETag` on `/content`                    | spec                    |
| Stable `Content-Length` on `/header` per (id,key) | assumed; spec-conformant|
| `HEAD /header` with the recipient key             | required                |
| New persistent state                              | none                    |
| New auth surface                                  | none                    |
| Service Worker                                    | not used                |

---

## 10. Recommendation

**Short term:** TAR route as the default "Download dataset" / "Download selected" action. Option C remains the right tool for small-batch native-file UX. Option A documented and linked for unattended multi-day workflows.

**Long term:** consider caching manifests by `(datasetId, pemChecksum, fileIdSetHash)`; revisit Option B if browser capabilities improve; keep the per-file proxy as the foundation.

---

## 11. Open questions

1. Pre-stream UX for multi-second manifest builds — spinner or explicit progress?
2. Right concurrency cap (32 today)? Per-user limiting?
3. Cache manifests server-side, or accept the per-resume cost?
4. Dedicated docs page for power-user resume workflows?
