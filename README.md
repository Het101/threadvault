# Threadvault

<p align="center">
  <img src="https://raw.githubusercontent.com/Het101/threadvault/main/docs/assets/hero.png" alt="Threadvault — protect your ACS chat history. Mirror, migrate and recover Azure Communication Services chat into your own PostgreSQL database." width="820">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/threadvault"><img alt="npm" src="https://img.shields.io/npm/v/threadvault?style=flat-square&labelColor=161B22&color=6D3BEB&logo=npm&logoColor=white"></a>
  <a href="https://github.com/Het101/threadvault/actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/Het101/threadvault/ci.yml?branch=main&style=flat-square&labelColor=161B22&label=ci&logo=githubactions&logoColor=white"></a>
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/node/v/threadvault?style=flat-square&labelColor=161B22&color=6D3BEB&logo=nodedotjs&logoColor=white"></a>
  <a href="https://github.com/Het101/threadvault/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/threadvault?style=flat-square&labelColor=161B22&color=6D3BEB"></a>
</p>

> **Azure Communication Services Chat retires on 30 September 2028.** Microsoft
> announced it in September 2026, and states that after the retirement date
> *"the supporting data and telemetry for retired and standalone services will
> be decommissioned"*. Your chat history goes with the service.
>
> If your workload uses **application-defined identities** — patients,
> customers, anyone who is not in your directory — Microsoft’s own guidance
> says those workloads *"should evaluate other communication providers or
> redesign the experience"*.
>
> From **23 October 2026**, new customers can no longer sign up for the
> retiring services.
>
> **[What this means, and how to get your history out →](https://github.com/Het101/threadvault/blob/main/docs/acs-chat-retirement.md)**

**Your Azure Communication Services chat resource should be disposable. Right now it isn't.**


ACS gives you no history export, and every identity it mints is scoped to one resource — `8:acs:<resourceGuid>_<userGuid>`. Move, rotate, or lose that resource and every identity you stored turns to garbage in the same instant. The only way back is a full REST walk plus a replay you write yourself, under pressure, at the worst possible time.

Threadvault is that walk and that replay, already written, already survived.

The mirror also reads **Twilio Conversations**, because "put the estate in a
database you own" is not an Azure argument. The identity machinery below is:
Twilio lets you set a message author outright, so most of what `doctor` looks
for cannot happen there.

<p align="center">
  <img src="https://raw.githubusercontent.com/Het101/threadvault/main/docs/assets/data-flow.png" alt="Azure Communication Services and Twilio Conversations both flowing through Threadvault into your own PostgreSQL database" width="760">
</p>

Mirror once and ACS becomes a cache. Every message lands in **your** database under **your** user IDs, with the **original** timestamps — so the day you need a new resource, you replay instead of negotiate.

<p align="center">
  <img src="https://raw.githubusercontent.com/Het101/threadvault/main/docs/assets/without-with.png" alt="Without Threadvault, moving the resource makes every stored identity garbage. With Threadvault, you replay from your own Postgres." width="760">
</p>

---

> ### Born from a production incident
>
> A resource move replayed 7,200 threads with participants turned off. Two defects followed: 7,022 messages showed the wrong author, and every thread rejected replies with `CommunicationError Forbidden`. Both were repairable only because the extract had preserved `metadata.originalSenderUserId` and the participant lists.
>
> Every rule below is a scar from that week. `doctor` exists to find these five things before they find you.
>
> **The full write-up, including what we got wrong and what to do if it is happening to you right now: [post-mortem](https://github.com/Het101/threadvault/blob/main/docs/postmortem-acs-chat-migration.md).**

**Rather not do the migration yourself?** It is available as a fixed-price job, from audit to a signed-off `verify` report. [Migration help →](https://github.com/Het101/threadvault/blob/main/docs/migration-help.md)

---

## Install

Nothing to install — `doctor` never reads or changes a message, so it is safe to point at a resource and see what it says:

```bash
npx threadvault doctor
```

<p align="center">
  <img src="https://raw.githubusercontent.com/Het101/threadvault/main/docs/assets/doctor-output.png" alt="threadvault doctor output: how much was walked and against what, then five named checks with four clean and one reporting an ACS thread that has no matching database row, then a What to do section explaining what that means, what to do about it and how to confirm it worked" width="760">
</p>

Or keep it around:

```bash
npm install -g threadvault
threadvault doctor
```

`npx threadvault`, not `npm threadvault` — the latter is not an npm subcommand,
so npm ignores the word and answers about itself. `npm threadvault --version`
prints *npm's* version, which looks like an answer and is not one.

**Node 22.12 or newer.** The current Azure SDK will not install on 20, and `commander` requires 22.12 — which is where Node 22 entered LTS, so anything earlier in the 22 line is already unsupported upstream.

Published with [npm provenance](https://www.npmjs.com/package/threadvault), so you can verify the package was built by CI from this repository rather than uploaded by hand.

## The 60-second version

```bash
export ACS_CONNECTION_STRING='endpoint=https://<resource>.communication.azure.com/;accesskey=<key>'
export DATABASE_URL='postgres://…'

npx threadvault probe               # which resource am I even pointing at?
npx threadvault doctor              # what is already broken?
npx threadvault mirror backfill --reader-acs-id 8:acs:… --commit
```

That's it. ACS is now disposable.

## Commands

| Command | What it does | Writes? |
|---|---|---|
| `probe` | Mints one throwaway identity to discover the resource GUID. Prints host + GUID, never the key. | Not your data. Mints and deletes one throwaway identity\* |
| `doctor` | Audits ACS + your database for the five failure modes below. | Not your data. Mints and deletes one throwaway identity\* |
| `mirror backfill` | Copies threads, participants, and messages into Postgres. Reads ACS, or Twilio Conversations with `--from-twilio`. | Only with `--commit` |
| `migrate extract` | Exports source chat history. | Writes a local dump and leaves ACS unchanged. |
| `migrate remap` | Maps host IDs, folds aliases, ensures members and seeds existing identities. With `--attachments`, points attachment links at their copies. | Creates a local dump and appends seeds only with `--commit`. |
| `migrate plan` | Inspects a dump or compares a pass with the ledger. | Read-only. |
| `migrate rehearse` | Exercises a synthetic thread on the target. | Writes immediately and cleans up the thread unless you specify `--keep`. |
| `migrate apply` | Replays threads and resumes from a ledger. | Writes chat history only with `--commit`. Probes the target either way. |
| `migrate verify` | Checks target membership, replay metadata, counts and optional message order. | Reads through existing members. |
| `migrate reattribute` | Fills missing host sender UUIDs on replayed posts. | Updates ACS metadata only with `--commit`. |
| `migrate writeback` | Updates host user and thread identifiers from the ledger. | Updates Postgres only with `--commit`. |
| `migrate attachments` | Lists the attachment files a dump links to in another storage account, and checks their copies with `--check`. | Writes local files only. |
| `migrate relink` | Points replayed attachment messages at their copied files. | Edits ACS messages only with `--commit`. |
| `migrate relink-previews` | Rewrites the copies of those messages that your app stores, such as last-message previews. | Updates Postgres only with `--commit`. |

\* To discover the resource GUID, `probe`, ACS-enabled `doctor` and `migrate apply` create and delete a temporary identity. This includes apply previews. Neither `doctor --no-acs` nor `migrate plan` contacts ACS.

## The five failure modes `doctor` catches

Each of these has cost somebody a weekend. `doctor` finds all five in seconds, without reading a single message body.

| # | Failure | Symptom you'd otherwise debug blind |
|---|---|---|
| 1 | **Stale identities** | A stored `acsUserId` belongs to a different resource GUID. Your app treats it as valid; ACS rejects it. |
| 2 | **System-only threads** | The only participant is the system identity, so nobody can reply. `CommunicationError Forbidden`. |
| 3 | **Misattributed messages** | ACS says the sender is the system, but the metadata names a real person. Every message shows the wrong author. |
| 4 | **Missing system identity** | No system-user identity on this resource. History is unrecoverable until one is minted. |
| 5 | **Split-brain threads** | A thread exists in ACS with no database row, or a row points at a thread that isn't there. |

```console
$ threadvault doctor
threadvault doctor
  resource  aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
  endpoint  example.communication.azure.com
  walked    7200 ACS thread(s), 41533 message(s), as 8:acs:aaaaaaaa-…_0000002c-…
  against   812 identit(ies) and 7200 thread(s) on record

  [1] stale-identities         649
  [2] system-only-threads      7200
  [3] misattributed-messages   7022
  [4] missing-system-identity  ok
  [5] split-brain-threads      ok

  - (1) user 4f3c… holds an identity that does not belong to resource aaaaaaaa-…
  - (2) thread 19:… has only the system identity as a participant — nobody else can reply
  … 14869 more (pass --json for the full list)

  What to do

  stale-identity  (649)
    means   The user holds an ACS identity minted against a different resource.
            It is not merely out of date, it is unusable: tokens cannot be
            issued for it and the user cannot read or post anywhere on this
            resource.
    do      Mint a new identity on this resource for each affected user and
            overwrite the stored one. Re-minting only where the field is empty
            is what left 649 of these in place — a wrong identity and no
            identity need the same repair.
    check   Re-run doctor. Check 1 returns to ok once every stored identity
            carries this resource GUID.
  …
```

The `walked` and `against` lines say what the run rests on, so `ok` means
*examined and clean* rather than *found nothing, possibly because it looked at
nothing*. Every finding comes with what it means, what to do and how to confirm
it worked — once per kind of problem, not once per occurrence. `--json` carries
the same guidance for anything reading it automatically.

Exit codes: **0** clean · **1** findings · **2** could not run.

### Running it on a schedule

Cron and CI already schedule things well, so there is no daemon here. What a
nightly run needs is not to report the same estate every night until nobody
opens the mail:

```bash
threadvault doctor --baseline .threadvault/baseline.json
```

It reports what changed since last time and **exits 1 only on new findings**,
so the job is quiet until something actually moves:

```console
  since     2026-09-26T04:26:27.106Z
  drift     1 new, 0 resolved, 1 unchanged
  + (5) database thread e7914fb9-… has no externalId
```

Two findings you have decided to live with stop being an alarm. A new one is
the only thing that wakes anybody.

A first run writes the baseline and exits **0** — the estate was already like
that, and the first scheduled run should not be the loudest one you ever see.
One baseline per resource; pointing it at another resource’s file refuses
rather than reporting the whole estate as new.

```bash
threadvault doctor --json          # pipe to jq, dashboards, alerting
threadvault doctor --no-acs        # database-only checks when ACS is unreachable
threadvault doctor --concurrency 8 # widen the ACS walk
```

## Mirroring into Postgres

```bash
threadvault mirror backfill --reader-acs-id 8:acs:…            # dry run: counts, writes nothing
threadvault mirror backfill --reader-acs-id 8:acs:… --commit   # for real
threadvault mirror backfill --reader-acs-id 8:acs:… --to-jsonl dump.jsonl
threadvault mirror backfill --reader-acs-id 8:acs:… --concurrency 8 --commit
```

`--concurrency` (default 4) is how many threads are walked at once. Overlapping request latency rather than waiting out each round trip is roughly the difference between 2 and 25 ACS operations per second, which on a real estate is the difference between an afternoon and a coffee. Messages *inside* a thread always stay serial — ACS assigns `sequenceId` on receipt, so ordering them concurrently would scramble the thread.

The schema is created for you (`threadvault_*` tables, `CREATE TABLE IF NOT EXISTS`). It does not touch your own tables.

It also records who each participant is, in `threadvault_identities`, keyed on
your user ID and the resource GUID taken from the ACS id. That is what lets a
second run recognise people it has already seen, and what gives `doctor`
somebody to check when you have no `threadvault.yml` mapping.

Three properties the mirror guarantees, all of them learned the hard way:

- **`sender_user_id` is your UUID, never an ACS identity.** ACS identities die with the resource. Yours don't.
- **`sent_at` is the original timestamp.** ACS stamps its own `createdOn` on replay; the true value is preserved separately and always wins.
- **Re-running is a no-op.** Upserts key on `external_id` / `external_message_id`, and participants without a host mapping get a *derived* stand-in id — so a second pass updates rows instead of duplicating them.

### Mirroring Twilio Conversations

```bash
export TWILIO_ACCOUNT_SID=AC…
export TWILIO_API_KEY_SID=SK…          # preferred: revocable on its own
export TWILIO_API_KEY_SECRET=…
# or, less good, TWILIO_AUTH_TOKEN=… which is the whole account

threadvault mirror backfill --from-twilio               # dry run
threadvault mirror backfill --from-twilio --commit
threadvault mirror backfill --from-twilio --to-jsonl dump.jsonl
```

The mirror is the part of this tool that was never about Azure. Putting the
estate somewhere you own, keyed to your own user ids, so the vendor becomes
disposable — that argument holds for any chat provider. A Twilio walk produces
the same records an ACS walk produces, so `migrate plan`, `migrate verify` and
the Postgres schema all work on it unchanged.

Two things are deliberately different, and both are because **Twilio does not
have the problem this tool was written for**:

- **No resource guard.** A Twilio credential names one account and the walk only
  reads. `ACS_EXPECT_RESOURCE` exists because an ACS identity is scoped to a
  resource and writing to the wrong one cannot be undone.
- **No identity minting.** Twilio takes the author as a plain string when a
  message is created. ACS does not — you must send as an identity you hold a
  token for and record the real sender in metadata, which is the root of
  misattribution, of stale identities, and of most of what `doctor` looks for.

`senderAcsId` in a dump carries the Twilio author, and participants reached over
SMS or WhatsApp are identified by their binding address. The field names are
byte-compatible with dumps taken before Twilio was supported, so read that one
as *the provider's own identifier for the sender*.

> **Verified against a live Twilio account.** Three conversations were created
> with known contents — 6 participants and 7 messages, one conversation
> deliberately left empty — walked with the built binary, and `migrate plan`
> returned 3 / 6 / 7 and 4 unique identities. The empty conversation survived,
> sequence ids came from Twilio's own ordinals, timestamps were Twilio's rather
> than stamped locally, and the fixtures were deleted afterwards.
>
> Twilio does **not** offer the Conversations API on trial accounts; it answers
> `401 … not available on a Trial account`. A paid account is needed to use this
> at all, which is worth knowing before you try.

## Migrating to a new resource

```bash
# 1. Export the old resource. Read-only.
threadvault migrate extract --out dump.jsonl --reader-acs-id 8:acs:… --concurrency 8

# 2. Read the dump before you trust it.
threadvault migrate plan --from-jsonl dump.jsonl
```

```console
threads:                           7200
participants:                      15843
messages:                          41207
  of those, ACS control messages:  2104
  replayable by apply:             39103
unique ACS identities:             1962
messages missing original sender:  0
messages missing original time:    0
resource GUIDs in dump:            aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
```

`plan` is the step people skip. Don't. `messages missing original sender` above zero means that many messages will land on the new resource with no recoverable author — and you will not notice until someone opens a thread.

```bash
# 3. Rehearse on a throwaway resource first.
threadvault migrate rehearse \
  --system-acs-id 8:acs:… \
  --non-system-acs-id 8:acs:… \
  --non-system-our-user-id <uuid>

# 4. Replay for real.
export ACS_EXPECT_RESOURCE='<new-resource-guid>'
threadvault migrate apply --from-jsonl dump.jsonl --state replay.jsonl
threadvault migrate apply --from-jsonl dump.jsonl --state replay.jsonl --commit
```

### Keep the replay ledger

`--state` is an append-only JSONL record of everything the replay has done: every identity minted on the new resource, and how far each thread got. It does two jobs, and both of them are the difference between a migration and an incident.

**It is the only link between the replayed threads and the people in them.** `migrate apply` mints an identity on the new resource for every participant. Lose that mapping and you have a byte-perfect copy of your chat history that nobody — not even the system user — can open.

**It makes the replay resumable.** A replay of a real estate takes a while, and ACS throttles. If the run dies at thread 5,000 of 7,200, re-running *without* a ledger creates 5,000 duplicate threads on the target, and cleaning that up means deleting threads by hand. With one, the re-run skips finished threads entirely and picks a half-delivered thread back up at the message it reached:

```console
$ threadvault migrate apply --from-jsonl dump.jsonl --state replay.jsonl --commit
Resuming from replay.jsonl: 1962 identit(ies), 4981 thread(s) already replayed
...
```

Preview with the same `--state` before committing. An ordinary preview skips finished threads. Use an incremental plan for message-level comparisons.

It is append-only on purpose: rewriting a whole state file after every thread is O(n) per thread and O(n²) over an estate, and a crash that truncates the last line costs one record instead of the whole ledger.

Back the file up, and use it to update your own user rows once the replay lands.

### Incremental passes

1. **Run the first pass.** Record the UTC time immediately before you start the full source extract. Save it as `WATERMARK`. If you use [host remapping](#optional-host-remap), remap the dump before planning and use the mapped file for every later step in this pass. Include a durable target member on every thread through remap or `--ensure-participants`. Save that member's target ACS ID as `ADMIN`. Review the plan, switch to the target connection and set `ACS_EXPECT_RESOURCE` to the target GUID. Run apply without `--commit`, review the summary, then commit and verify. Keep the same ledger for every pass.

   ```bash
   threadvault migrate extract --reader-acs-id "$READER" --out full.jsonl.gz
   threadvault migrate plan --from-jsonl full.jsonl.gz
   # Switch to the target connection and set ACS_EXPECT_RESOURCE before apply.
   threadvault migrate apply --from-jsonl full.jsonl.gz --state replay.jsonl --workers 8
   threadvault migrate apply --from-jsonl full.jsonl.gz --state replay.jsonl --workers 8 --commit
   threadvault migrate verify --from-jsonl full.jsonl.gz --state replay.jsonl --order-sample 400
   ```

2. **Catch up while the source is live.** Switch back to the source connection. Record the new start time before extracting. Use the previous watermark and include any new host threads with no activity in `quiet.txt`. Omit `--also-thread-ids` if there are none. Remap again if needed. Review the incremental plan and switch back to the target for apply and verify. Advance the watermark to the new start time only after you have accounted for extraction errors and verified this pass. Use fresh filenames each time.

   ```bash
   threadvault migrate extract --reader-acs-id "$READER" --out delta.jsonl.gz \
     --changed-since "$WATERMARK" --margin 3600 --also-thread-ids quiet.txt
   threadvault migrate plan --from-jsonl delta.jsonl.gz --incremental --state replay.jsonl
   # Switch back to the target and check ACS_EXPECT_RESOURCE.
   threadvault migrate apply --from-jsonl delta.jsonl.gz --incremental --state replay.jsonl \
     --admin-acs-id "$ADMIN" --workers 8
   # Review the dry run before committing.
   threadvault migrate apply --from-jsonl delta.jsonl.gz --incremental --state replay.jsonl \
     --admin-acs-id "$ADMIN" --workers 8 --commit
   threadvault migrate verify --from-jsonl delta.jsonl.gz --state replay.jsonl --order-sample 400
   ```

3. **Run the final pass at freeze.** Stop source writes and wait for the last host import. Take a fresh full extract without activity filters. Reconcile the thread inventory against the host and the ledger. Remap with the final host mappings. Repeat step 2 from the incremental plan onward using the full file and the original ledger. Verify the whole file without a thread filter. Review the [findings](#verification-findings), then [preview and commit writeback](#point-your-app-at-it) before switching traffic. Repeat the writeback preview to confirm that no intended updates remain.

#### Caveats

- Each selected thread must contain its complete history. The activity filter selects threads, not individual messages. It can miss edits, deletions and quiet threads. A thread absent from a filtered dump is outside the comparison.
- Use one writer per ledger and keep input files unchanged during a run. Workers share one migrator and ledger. A stable hash of the source thread ID assigns work to serial queues. A failed worker leaves other workers' checkpoints intact. You can change the worker count on retry.
- The plan reports unchanged threads, grown threads, new messages on grown threads, new threads, prefix mismatches, shrunk threads and unverified prefixes. Older ledgers with only counts cannot prove which IDs arrived. Apply reads target replay metadata to check those counts and saves recovered IDs on commit.
- Apply skips finished threads unless you specify `--incremental`. A changed prefix or shorter history blocks incremental apply. Forcing a pass only appends unseen IDs. It cannot remove or reorder history, and edits under an existing ID are invisible to this comparison. A backfill can therefore cause an order finding.
- Pass the same `--ensure-participants` file to apply and verify if you used one. A resumed thread restores missing senders and ensured members. It does not synchronize every roster change: someone added to a source thread since the last pass is not added on the target until they send a message, unless an ensure rule names them.
- Back up the ledger with each dump. A remote send and a local checkpoint cannot be committed atomically, so a run killed in between leaves the target one message ahead of the ledger. Apply handles this: before resuming an unfinished thread it checks the newest target messages for the next pending original message ID and records it instead of sending it again. A count-only ledger that is behind the target is resumed from the target's replay IDs. A target that is behind the ledger is refused, naming the thread.
- Dumps, remapped files and ID lists stream gzip when the path ends in `.gz`. The ledger must be a plain `.jsonl` file for any command that writes to it (`apply`, `remap --commit`, `writeback`): a torn final gzip member would make the whole ledger unreadable, while a torn plain line costs one record. A compressed copy can still be read by `plan`, `verify` and `reattribute`. The ledger, ID files and ensure files load into memory.

### Optional host remap

The existing mirror remap is unchanged. For a portable file, configure a
trusted `threadvault.yml` and a read-only host account. Example using
illustrative views with column aliases expected by the command:

```yaml
remap:
  mapTsv: mapping.tsv
  systemQuery: SELECT user_id::text AS key, target_id AS acs FROM system_identity
  foldIds: []
  dropIds: []
  ensureSystem: true
  ensureQuery: SELECT legacy_id AS thread, subject_id::text AS key FROM subjects
  seedQuery: SELECT user_id::text AS key, target_id AS acs FROM target_identities
```

`mapTsv` is headerless old ACS ID, tab, host UUID. Alternatively use
`mapQuery` returning `acs` and `key`. Use full IDs and trusted single SELECTs.
`systemQuery` returns exactly one target identity. Optional `foldDisplayName`
matches a participant label exactly within a thread. Folded participants take
the system key. Messages from a folded author are sent as the system identity
with no host sender, so they show as the system user in the host app. The
original author's ACS ID stays in `originalSenderAcsId`. When you later map
that person (remove them from `foldIds` and add them to the map), verify
reports their earlier messages as `sender-mapped-after-replay` and
`migrate reattribute` can name them. Drop IDs omit participant rows only. Ensure rules materialize
participants in the output. Seed queries must select only the intended
target. Set `ACS_EXPECT_RESOURCE` for seed validation and `DATABASE_URL`
for queries. No ACS call is needed for remap.

```sh
threadvault migrate remap --from-jsonl dump.jsonl.gz --out mapped.jsonl.gz \
  --state replay.jsonl --seed-from-db --json
# Repeat with --commit to create a fresh output and append seeds.
```

Use that mapped file consistently for plan, apply and verify. Remap dry runs
stage mappings in memory. Commit checks the existing ledger for conflicts.
For passwordless PostgreSQL URLs, use `PGPASSFILE` or `~/.pgpass` (0600 on
Unix). Matching uses the original host, port, database and user before DNS.
Set `PG_TLS_SERVERNAME` to the certificate DNS name for a private alias.
This explicitly enables verified TLS.

### Move attachment files

A chat message can link to a file in the old app's storage account instead of carrying it. A replay copies the link, not the file, so those messages break when the old account is locked down or retired. Threadvault lists the files to copy, checks the copies and points the messages at them. It also updates the copies of those messages that your app stores.

Message content is read as JSON with the link in one field: `azureFileName` by default, with `mimeType` and `fileSizeInBytes` next to it. Configure the move in `threadvault.yml`:

```yaml
attachments:
  sourcePrefix: https://oldaccount.blob.core.windows.net/chat-files/  # old container root, with the trailing slash
  targetPrefix: migrated/   # path of the copies inside the new container; '' for its root
  # field: azureFileName    # optional: your own field names
  # typeField: mimeType
  # sizeField: fileSizeInBytes
```

1. List the files. Set `ATTACHMENTS_SOURCE_SAS_URL` to a SAS URL for the old container with read permission. `--check` reads each file's real type and size through it.

   ```sh
   threadvault migrate attachments --from-jsonl dump.jsonl.gz --out attachments.csv --files files.txt --check --json
   ```

   `attachments.csv` has one row per attachment message: source URL, blob name, target path, status, type and size. `files.txt` lists each blob name once. A row that cannot move says why: `empty`, `not a URL`, `outside source`, `bad encoding` or `missing at source`. Exit 1 means at least one row is not `ok`. Both files name your users' documents: protect them like the dump.

2. Copy each name in `files.txt` from the old container to `<targetPrefix><name>` in the new container, keeping the name unchanged. `azcopy copy --list-of-files files.txt` reads this format.

3. Check the copies. Also set `ATTACHMENTS_TARGET_SAS_URL` to a read SAS URL for the new container, and run step 1 again. A row stays `ok` only when its copy exists with the same size, and the same MD5 when both files have one. Other rows show `missing at target`, `size differs` or `md5 differs`. `files.txt` still lists them, so you can copy them again and recheck. A refused SAS stops the check at the first file.

4. Point the messages at the copies. Only `ok` rows are used.
   - **Before replay:** add `--attachments attachments.csv` to `migrate remap`. The replay then sends the new links, and nothing needs editing afterwards.
   - **After replay:** `migrate relink` edits the replayed messages in place. Set `ACS_CONNECTION_STRING` and `ACS_EXPECT_RESOURCE` for the target. It reads each thread as the ledger's migrator, or as `--reader-acs-id`. `--commit` probes the resource and reads every edit back.

     ```sh
     threadvault migrate relink --attachments attachments.csv --state replay.jsonl --json
     threadvault migrate relink --attachments attachments.csv --state replay.jsonl --commit --json
     ```

5. Update your app's copies. Apps often store each thread's latest message for a thread list or an inbox. Those copies change only when the app handles a new message event, so edits in ACS do not reach them. Set `DATABASE_URL`. `migrate relink-previews` rewrites every column you name in one transaction.

   ```sh
   threadvault migrate relink-previews --attachments attachments.csv \
     --preview ChatThread.lastMessage --preview inbox.thread_views.last_message --json
   # Review the counts, then repeat with --commit.
   ```

Rules that apply to every step:

- Links are matched against the manifest exactly, ignoring any SAS query. Do not rewrite them with SQL `replace()`. A link can be %-encoded (`lorem%20ipsum.pdf`) while the blob is named `lorem ipsum.pdf`, and the manifest records both.
- Only the link changes. A type and size are added when a message lacks them and are never overwritten. Server-side copies often arrive as `application/octet-stream`, so the manifest keeps the source's type, inferred from the extension when the source is just as vague.
- `relink` edits only replayed text and HTML messages sent by an identity in the ledger, never a message someone sent from your app. Only a message's sender can edit it, so `relink` acts as each sender. A message sent as a migrator identity that has since been deleted cannot be relinked: relink before you retire it, or use remap before replay.
- `relink` reads each message before and after its edit and never retries an edit blindly. A message that changes in between counts as `changed` and is left alone. Exit 1 means some thread or message could not be checked or edited, and the others still succeed. Rerunning is safe: finished messages count as `alreadyCorrect`.
- ACS marks an edited message as edited (`editedOn`). Whether that shows depends on your app: check one thread before committing the rest.
- `relink-previews` updates whole values. Each distinct value must update exactly as many rows as were read, or nothing is written. It works on text and jsonb columns. Name each column `table.column` or `schema.table.column` in its exact case, because identifiers are quoted. Values that already point at a copy count as `alreadyDone`.

### Library entry

The ESM entry includes these runtime exports and TypeScript types.

```ts
import {
  migrateExtract, parseRec, migratePlan, migrateApply, migrateVerify,
  migrateReattribute, migrateWriteback, ReplayLedger, indexMessages, compare, prepare,
  findAttachments, checkFiles, filesToCopy, toCsv, parseManifest, linksFrom,
  relinkContent, relinkRecords, migrateRelink, relinkPreviews,
  type ThreadProgress, type Rec, type ManifestRow, type AttachmentSettings,
} from 'threadvault/migrate';
```

For incremental apply, pass `reopen` to return a fresh stream over the same input. Without it, the library buffers a one-shot iterable in memory.

### Prove it worked

`apply` reports what it sent. `verify` reports what actually arrived, which is the only number worth trusting after a migration:

```bash
export ACS_CONNECTION_STRING='…'   # the NEW resource
threadvault migrate verify --from-jsonl dump.jsonl --state replay.jsonl
```

```console
threadvault migrate verify

  threads in source   7200
  verified clean      7199
  target-native       0
  order checked       0

  never-replayed       ok
  incomplete           ok
  unreadable           ok
  message-count        1
  participant-count    ok
  unattributed         ok
  sender-mapped-after-replay ok
  out-of-order         ok
  untimed              ok

  - (message-count) thread 19:…: source has 14 message(s), target has 13
```

#### Verification findings

Verify reads target membership and message metadata. It ignores control events and compares replayed text and HTML posts with the selected source. A finding counts affected threads. The native-post total counts individual messages.

| Report entry | Meaning | What to do |
|---|---|---|
| `target-native` (`targetNative` in JSON) | These target posts lack the `replayed: "true"` marker. They are excluded from the replay count. | This is informational. Preserve them and investigate if the target should have been idle. |
| `never-replayed` | The ledger has no target for this source thread. | Check the input and ledger before replaying it. |
| `incomplete` | The last checkpoint is unfinished. | Resume with the same ledger and verify again. |
| `unreadable` | No available reader could inspect the thread. | Check membership and supply an authorized target reader. |
| `message-count` | The number of replayed posts differs from the source. | Compare original message IDs for missing or duplicate deliveries before retrying. |
| `participant-count` | An expected identity is absent after folding aliases and excluding recorded migrators. That person gets `Forbidden` when they reply. | Check the mapping and ensure rules. Restore authorized access and verify again. |
| `unattributed` | The source expects a host sender but the replay lacks the host UUID. | Check the original message ID and the authoritative mapping. Older ledgers may lack evidence of a later mapping. |
| `sender-mapped-after-replay` | The ledger recorded an unmapped delivery and the current source now expects a host sender. | Review the mapping and follow the [metadata correction procedure](#correct-sender-metadata). |
| `untimed` | A replayed post lacks `originalCreatedOn`. | Check the source timestamp and replay metadata before relying on the timeline. |
| `out-of-order` | A sampled thread has an invalid or decreasing original timestamp in target sequence order. | Review backfills, timestamps and source sequence IDs before cutover. |

Only missing members are a finding. Extra target members are normal once the host app is live (staff added after cutover, or a migrator the ledger never recorded), so the JSON `detail` counts them as `extra` without failing the thread. Messages with no expected host sender do not trigger an attribution finding.

#### Correct sender metadata

Use `migrate reattribute` when a host mapping becomes available after replay. It fills an empty `originalSenderUserId` from the remapped source's `ourSenderUserId`. The ACS sender stays the same. The command preserves the other metadata and never sends message content, reposts a message or modifies the ledger.

1. Review the new sender mappings and regenerate the remapped extract. Set `ACS_CONNECTION_STRING` and `ACS_EXPECT_RESOURCE` for the target. Put one affected source thread ID per line in `affected.txt`.
2. Preview the changes. The command reads the target as a mapped participant. You can pass `--reader-acs-id` to select a current target member. Omit `--thread-ids affected.txt` to scan the whole extract.

   ```sh
   threadvault migrate reattribute --from-jsonl mapped.jsonl.gz --state replay.jsonl --thread-ids affected.txt --json
   ```

3. Review `candidates` and resolve conflicts before committing. Pause concurrent edits because ACS can accept another edit between the final read and the update. Commit probes the target resource, rereads each candidate as the actual author, updates only metadata and reads it back to confirm the change. The reader cannot grant edit rights.

   ```sh
   threadvault migrate reattribute --from-jsonl mapped.jsonl.gz --state replay.jsonl --thread-ids affected.txt --commit --json
   threadvault migrate verify --from-jsonl mapped.jsonl.gz --state replay.jsonl --thread-ids affected.txt --json
   ```

ACS marks an updated message as edited (`editedOn`). Whether that shows depends on the host app: check one thread in the app before committing the rest. Only a message's sender can edit it, so posts sent as a migrator that was later retired cannot be corrected. Posts from unmapped or folded authors are sent as the system identity, which stays a member, so they can.

Each candidate must belong to a finished ledger thread and match a unique replayed post by original message ID and timestamp. The author must be a known target identity. Native posts, unmapped sources and correct attributions need no edit. A different nonempty attribution is a conflict. For an unavailable author, check whether the original sending identity still has access. A retired identity may make correction impossible.

The report contains counts only. Exit 1 means an unavailable thread or author, a missing or ambiguous match, a conflict, a concurrent change or an unconfirmed edit. Other candidates can still succeed. Preview again after resolving the issue. Confirmed corrections count as `alreadyCorrect` on subsequent runs.

### Point your app at it

Until your own rows change, the app still opens the old threads with the old identities. `writeback` reads the ledger and updates two columns, named in the `host:` section of `threadvault.yml`: each thread row's external id, and each user's ACS id.

```bash
export DATABASE_URL='…'            # the HOST application database
threadvault migrate writeback --state replay.jsonl
threadvault migrate writeback --state replay.jsonl --commit --clear-stale
```

The dry run reports exactly what `--commit` will do, and everything happens in one transaction. Two cases are left alone and reported:

- **Conflict:** a user who already holds a different identity on the target. That identity is in other threads there, and overwriting it would lock them out. Seed the ledger with it and replay instead.
- **Unfinished:** a thread the ledger has not finished. Pointing the app at it shows a conversation with messages missing.

**Stale** users still hold an identity from another resource and get nothing from the ledger. They are usually people with no thread to replay, so nothing was minted for them. Their chat will not open on the target, and an app that only mints when the column is empty never fixes it. `--clear-stale` sets their ACS id to NULL in the same transaction, so the app mints a new one on first use.

Running it again after a commit reports everything as already done.

**The full migration is then:** `extract` → optional `remap` → `plan` → `rehearse` → `apply` → `verify` → `writeback`. Nothing in that chain asks you to trust it.

## Safety model

| Guarantee | How |
|---|---|
| **Dry run by default** | Apply, remap and writeback preview changes by default. See [Commands](#commands) for probes, file output and rehearsal writes. |
| **Resumable replay** | With `--state`, an interrupted `migrate apply` resumes instead of duplicating the estate. Progress is recorded as it happens, not at the end. |
| **One bad thread is not a failed run** | A thread that cannot be read is reported and skipped, with a count at the end. An extract over thousands of threads does not end on one of them. |
| **Resource GUID guard** | `ACS_EXPECT_RESOURCE` is required for any ACS write. The command probes the target and refuses on mismatch. |
| **Participants always restored** | There is no flag to skip them. Both production defects came from skipping them. |
| **PHI-safe logging** | `content` / `text` / `html` / `body` are stripped before anything is printed, `--json` output included. `doctor` discards message bodies at the SDK boundary and never reads them at all. A test fails the build if any source file writes to stdout without going through the redacting logger. |
| **Secrets never printed** | ACS access keys and Postgres URL passwords are redacted from every log line, including error messages. |
| **Read-only connections** | `doctor` opens Postgres with `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`. |
| **Verified TLS** | Remote Postgres connections verify the server certificate by default. |

## Configuration

### Setting the connection string

```bash
export ACS_CONNECTION_STRING='endpoint=https://<resource>.communication.azure.com/;accesskey=<key>'
```

**The quotes are not optional.** Without them your shell ends the command at the
`;`, the variable holds only the endpoint, and the key disappears with no
warning — you get `Invalid connection string` and no clue why. It is the most
common way to lose an hour with this tool, so `probe` now detects it and says
so. On Windows PowerShell:

```powershell
$env:ACS_CONNECTION_STRING = 'endpoint=https://<resource>.communication.azure.com/;accesskey=<key>'
```

A `.env` file in the working directory is read automatically and needs no
quoting. Copy [`.env.example`](https://github.com/Het101/threadvault/blob/main/.env.example) to `.env` to start.

### What each command needs

| Command | `ACS_CONNECTION_STRING` | `ACS_EXPECT_RESOURCE` | `DATABASE_URL` | Also |
|---|---|---|---|---|
| `probe` | **required** | optional — compared if set | — | — |
| `doctor` | required unless `--no-acs` | required with `--no-acs` | optional; without it, only what ACS lists | `threadvault.yml` to read your own tables |
| `mirror backfill` | required unless `--from-jsonl` | — | required with `--commit` | `--reader-acs-id`, or `--to-jsonl` to skip Postgres |
| `migrate extract` | **required** | — | — | `--reader-acs-id`, `--out` |
| `migrate remap` | — | Required for system and target identity seeds | Required for configured queries, including `--seed-from-db` | `remap:` configuration, `--from-jsonl`, `--out` and `--state`. TSV-only mapping needs no database. |
| `migrate plan` | — | Optional for the full plan's stale-ID count | Required with `--from-mirror` | Choose `--from-jsonl` or `--from-mirror`. Add `--state` for `--incremental`. |
| `migrate rehearse` | Target | Required | — | Use `--mint` or supply `--system-acs-id` and `--non-system-acs-id`. |
| `migrate apply` | Target | Required | Required with `--from-mirror` | Choose an input and keep `--state`. For `--incremental`, use the existing ledger and supply `--admin-acs-id` when a replacement migrator needs access. |
| `migrate verify` | Target | — | Required with `--from-mirror` | Choose an input and supply `--state`. |
| `migrate reattribute` | Target | Required | — | Supply `--from-jsonl` and `--state`. |
| `migrate writeback` | — | Optional guard against a mismatched ledger | Required | Supply `--state` and a `host:` mapping. |
| `migrate attachments` | — | — | — | `attachments:` configuration, `--from-jsonl` and `--out`. `--check` needs `ATTACHMENTS_SOURCE_SAS_URL`. |
| `migrate relink` | Target | Required | — | Supply `--attachments` and `--state`. |
| `migrate relink-previews` | — | — | Required | Supply `--attachments` and a `--preview` for each column. |

A full plan over a JSONL file needs no credentials. An incremental file plan also reads the ledger locally.

### Every variable

| Variable | Default | Purpose |
|---|---|---|
| `ACS_CONNECTION_STRING` | — | The resource to read or write. `ACS_NEW_CONNECTION_STRING` and `AZURE_COMMUNICATION_CONNECTION_STRING` are also accepted, in that order of preference. |
| `ACS_EXPECT_RESOURCE` | — | The resource GUID you intend to write to. Every ACS write refuses without it, probes the target, and refuses again if the GUID differs. Get it from `probe`. |
| `DATABASE_URL` | — | Standard Postgres URL. `doctor` opens it read-only. |
| `TWILIO_ACCOUNT_SID` | — | `AC…`. Required for `--from-twilio`. |
| `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | — | `SK…` and its secret. Preferred over the auth token, because a key can be revoked on its own. |
| `TWILIO_AUTH_TOKEN` | — | Used only when no API key is set. This is the whole account; prefer a key. |
| `TWILIO_BASE_URL` | Twilio | Override the Conversations endpoint — for a regional host, or a stand-in server. Must be `https` unless it is loopback, because this URL carries the credential and the message bodies. |
| `ACS_RETRY_ATTEMPTS` | `8` | Retries through ACS throttling; `retry-after` is honoured when ACS sends it. Permission and not-found errors fail at once rather than backing off through a schedule that cannot succeed. |
| `PGPASSFILE` | `~/.pgpass` | If the URL omits its password, match the original host, port, database and user before DNS resolution. Use mode 0600 on Unix. |
| `PG_TLS_SERVERNAME` | URL hostname | Set the certificate DNS name when connecting through a private alias. An explicit value enables TLS and certificate verification. |
| `PG_SSL_NO_VERIFY` | `false` | Skips TLS certificate verification for remote Postgres. An escape hatch for a private CA. Leave it off — that connection carries credentials and message bodies. |
| `PG_HOST_OVERRIDE` | — | `host=address` pairs, comma-separated, for pinned DNS. |
| `PG_CONNECT_ATTEMPTS` | `5` | Connection retries, with backoff. |
| `PG_STATEMENT_TIMEOUT_MS` | `120000` | Per-statement limit on every Postgres connection. `0` turns it off. |
| `ATTACHMENTS_SOURCE_SAS_URL` | — | SAS URL for the old storage container, with read permission. `migrate attachments --check` reads each file through it. |
| `ATTACHMENTS_TARGET_SAS_URL` | — | SAS URL for the new container, with read permission. When set, `--check` also confirms each copy. |

Threadvault never prints the value of any of these. Access keys and database
passwords are stripped from every log line, error message and `--json` payload.

### Flags worth knowing

| Flag | When to use it |
|---|---|
| `--json` | Every `migrate` command and `doctor` can print a machine-readable final summary. Check the exit code as well. |
| `--state <path>` | Keep one replay ledger for remap, apply, incremental planning, verify, reattribute, relink and writeback. |
| `--incremental` | Plan compares selected histories with the ledger offline for file input. Apply revisits finished threads and sends only unseen replayable IDs. |
| `--workers <n>` | Apply runs 1 to 64 parallel queues. The default is 1. Each thread stays serial. |
| `--admin-acs-id <id>` | Supply a target member who can invite the replacement migrator on every resumed thread. |
| `--force` | Use only with incremental apply after reviewing a shrink or changed prefix. It cannot bypass missing proof of a legacy delivery. |
| `--thread-ids <file>` | Extract bypasses listing. Verify, reattribute and relink limit their scope to the listed source threads. Use one source ID per line. |
| `--changed-since <iso>` | Extract lists accessible threads and keeps those whose last message is at or after the adjusted cutoff. Include a timezone. |
| `--margin <seconds>` | Extract subtracts this overlap from the cutoff. The default is 3600 seconds. Use 0 for the exact cutoff. |
| `--also-thread-ids <file>` | Add explicit source IDs to the extract selection. Use this with activity filtering instead of combining `--changed-since` and `--thread-ids`. |
| `--order-sample <n>` | Verify checks up to this many multi-message threads for nondecreasing original timestamps. The default is 0. |
| `--seed-from-db` | Remap reads existing target IDs with `remap.seedQuery`. Review the preview before appending seeds with `--commit`. |
| `--ensure-participants <file>` | Give apply and verify the same JSONL records containing `legacyThreadId` and a ledger `key` for each required member. |
| `--commit` | Apply, remap, reattribute, relink, relink-previews, writeback and mirror database backfill preview changes without this flag. Extract writes its output directly and rehearse writes a test thread. |
| `--clear-stale` | Writeback with `--commit` clears other-resource identities that the ledger does not replace. Review stale users first. |
| `--concurrency <n>` | Extract, verify and mirror backfill walk up to this many threads at once. The default is 4. |
| `--no-bodies` | Extract omits message content for planning and verification. Apply refuses these dumps. |
| `--mint` | Rehearse creates temporary identities on an empty target and removes them afterwards. |
| `--from-twilio` | Mirror backfill reads Twilio Conversations. |
| `--attachments <file>` | Remap, relink and relink-previews read the manifest from `migrate attachments`. Only `ok` rows are used. |
| `--check` | Attachments reads each file's type and size from the source, and confirms each copy when `ATTACHMENTS_TARGET_SAS_URL` is set. |
| `--files <path>` | Attachments writes each blob name to copy once per line, for `azcopy --list-of-files`. |
| `--preview <column...>` | Relink-previews rewrites these columns. Use `table.column` or `schema.table.column` in the exact case. |

### Reading your own tables

`doctor` can audit your app's existing schema before you have mirrored anything — no migrations, no schema changes. Drop a `threadvault.yml` next to where you run it:

```yaml
host:
  usersTable: UserDetails
  usersIdColumn: user_id
  usersAcsIdColumn: acsUserId
  usersSystemColumn: isSystemUser
  threadsTable: ChatThread
  threadsIdColumn: id
  threadsExternalIdColumn: externalId
  participantsTable: ChatParticipant
  participantsThreadColumn: threadId
  participantsUserColumn: userId
```

Every value is validated as a bare SQL identifier and quoted. They are never interpolated as SQL.

## Troubleshooting

Everything here has happened to a real person.

### `npm threadvault --version` prints something like `10.8.2`

That is npm's version, not Threadvault's. `threadvault` is not an npm
subcommand, so npm ignores it and answers `--version` about itself. Use:

```bash
npx threadvault --version        # without installing
threadvault --version            # if installed globally
```

### `Invalid connection string`, or `no accesskey= in the connection string`

Your shell ate the key. This:

```bash
export ACS_CONNECTION_STRING=endpoint=https://x.communication.azure.com/;accesskey=abc123
```

ends the command at the `;`, so the variable holds only the endpoint and
`accesskey=abc123` is run as a separate command. Quote it:

```bash
export ACS_CONNECTION_STRING='endpoint=https://x.communication.azure.com/;accesskey=abc123'
```

A `.env` file needs no quoting, which is why it is the less error-prone option.

### `INCONCLUSIVE: could not read the resource GUID`

`probe` could not mint an identity, so it does not know which resource you are
pointed at and will not guess. The line above it says why — usually the
connection string above, or a key without `Contributor` on the ACS resource.
It exits `2`; it does not exit `0` and shrug.

### `CommunicationError Forbidden` when replying to a thread

The user is not a participant of that thread on the ACS resource, which is what
a replay that skipped participants leaves behind. `doctor` reports it as
`system-only-threads`. The [post-mortem](https://github.com/Het101/threadvault/blob/main/docs/postmortem-acs-chat-migration.md)
covers what to do about it.

### `migrate apply` refuses to start

It requires `ACS_EXPECT_RESOURCE`, probes the target, and refuses if the GUID
differs. That is deliberate: it is the check that stops a replay landing on the
wrong resource. `migrate rehearse` requires it too, for the same reason.

### Apply requires --admin-acs-id

A previous migrator retired or the ledger cannot identify an active creator. Pass `--admin-acs-id` with the ACS ID of a current target member who can invite participants on every affected thread. Check the target GUID and the member's access first. A host UUID or source identity will not work.

### Cannot establish legacy prefix

A count-only checkpoint needs matching target replay IDs. A missing ID, duplicate ID or count discrepancy prevents recovery. Confirm the ledger and target belong together. Compare the complete source history with target replay metadata in delivery order, excluding native posts. Recover a trusted ledger or reconcile the discrepancy before retrying. `--force` cannot reconstruct missing evidence.

### A later pass returns 403 Forbidden

Check which operation failed. The admin must be able to read the target roster and invite the current migrator. The sender must also be a member under its current target identity. Check for changed mappings, retired identities and missing ensured members. Restore only authorized access, then retry with the original ledger and the same input. On a verify-only failure, try `--reader-acs-id` with a current target member.

### Exit codes

- `0` means the command completed without findings that affect its exit status.
- `1` means findings or a mismatch. In particular, `migrate plan --incremental` exits 1 for a selected count-only checkpoint with deliveries it cannot verify offline (`unverified`), a shorter history or a prefix mismatch. An unverified count alone is not proof of message loss. Run incremental apply without `--commit` to check the target first.
- `2` means the command could not run. Check the inputs, configuration and access before retrying.

## Design rules

These aren't style preferences — each one is a bug that reached production.

- **An ACS identity is never an identifier you store as truth.** It is resource-scoped and temporary. Your UUID is the identifier.
- **`metadata.originalSenderUserId` is the only attribution read path.** `originalSenderAcsId` is written for forensics and never read back — it names an identity on a resource that may not exist.
- **The original timestamp travels in metadata.** ACS cannot backdate `createdOn`.
- **An identity that belongs to another resource is exactly as broken as no identity.** Code that only re-mints on *empty* is how 649 stale identities became permanent.
- **Messages inside a thread stay serial.** ACS assigns `sequenceId` on receipt. Concurrency goes across threads, never within one.

## Development

```bash
npm install
npm run dev -- doctor     # tsx, no build step
npm test                  # vitest
npm run typecheck
npm run build             # tsup → dist/
```

Test fixtures are synthetic — lorem text, never real names, never clinical content. Message bodies never appear in tests, logs, or issues.

## Contributing

Issues and pull requests welcome. Please don't include real chat content, connection strings, or resource GUIDs from a live tenant in a bug report — a redacted `doctor --json` is almost always enough.

**The most useful thing you can send is a run.**
[I ran it — here is what it found](https://github.com/Het101/threadvault/issues/new?template=run_report.yml)
takes a minute, and a run that found *nothing* counts: it tells me the checks
work against an estate I have never seen, which is the one thing I cannot test
for myself. Every defect in this tool so far came from running it against
something real rather than from a test.

## Project

| | |
|---|---|
| [Troubleshooting](#troubleshooting) | The things that have actually gone wrong for people |
| [ACS Chat retirement](https://github.com/Het101/threadvault/blob/main/docs/acs-chat-retirement.md) | What the 2028 retirement means for your message history, and what to do before the date |
| [First real run](https://github.com/Het101/threadvault/blob/main/docs/first-real-run.md) | Pointing it at an actual ACS resource for the first time, one safe stage at a time |
| [CONTRIBUTING.md](https://github.com/Het101/threadvault/blob/main/CONTRIBUTING.md) | How to build it, the rules a PR is held to, and why each one exists |
| [SECURITY.md](https://github.com/Het101/threadvault/blob/main/SECURITY.md) | How to report a vulnerability, and the guarantees the code is built to keep |
| [CHANGELOG.md](https://github.com/Het101/threadvault/blob/main/CHANGELOG.md) | What changed, including the breaking bits |
| [ROADMAP.md](https://github.com/Het101/threadvault/blob/main/ROADMAP.md) | Where it is going, and what it will deliberately not do |
| [Post-mortem](https://github.com/Het101/threadvault/blob/main/docs/postmortem-acs-chat-migration.md) | The incident that produced this tool, in full |
| [CODE_OF_CONDUCT.md](https://github.com/Het101/threadvault/blob/main/CODE_OF_CONDUCT.md) | How we behave here |

Threadvault is pre-1.0. The commands and their guarantees are stable; flags may
still move, and anything that does will be called out in the changelog.

Every command has been run against real infrastructure rather than mocks —
production and UAT ACS resources, a live Twilio account, and Postgres 17.
[What is verified](https://github.com/Het101/threadvault/blob/main/ROADMAP.md#what-is-verified)
lists which command against what, and what each run turned up: nine defects,
none of which the test suite caught.

1.0 waits on something the author cannot tick — somebody else migrating a real
estate with it.

## License

Apache-2.0. See [LICENSE](https://github.com/Het101/threadvault/blob/main/LICENSE).
