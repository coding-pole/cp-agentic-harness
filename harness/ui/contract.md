# Harness UI API

All collections return JSON objects. Unknown IDs return 404. Nullable fields use null.
Scalar IDs are opaque and URL-encoded. Diagnostics are arrays of human-readable strings.

- `GET /api/changes` → `{changes, diagnostics}`. A summary is `{id,title,source,stage,status,blocker,decision,updatedAt,diagnostics}`. Source is the canonical source object. Blocker is null or `{code,owner,detail,resolution}`. Decision is null or `{question,owner,resolution}`.
- `GET /api/changes/:id` → summary plus `{outcome,prerequisites,dependents,acceptance,verification,attempts,checkpoint,documents,worktreeId}`. Edges are `{label,changeId,kind,status,evidence}`. Acceptance rows are `{id,criterion,plan,status,evidence}`, where plan is null or `{step,check,expected}` and evidence is an array of `{label,status,detail,documentId}`. Verification contains run-level local check, CI and review evidence in the same evidence shape. Evidence statuses include passing, failing, stale, missing, and missing-screenshot. Attempts are chronological `{id,step,status,summary,timestamp}`. Checkpoint is a SHA or null. Documents contain catalog entries as below.
- `GET /api/roadmap` → `{milestones,diagnostics}` with `{id,title,outcome,slices}`; slice shape `{id,title,outcome,status,changeIds,eligibility:{eligible,reasons,evidence}}`. Statuses use canonical roadmap spelling. Progress is derived from all slices.
- `GET /api/documents` → `{documents,diagnostics}`. Entries `{id,title,path,role,revision,counterpartId}`. Roles include current, approved, draft and evidence. Detail adds `{content,truncated,mediaType}`. Text is plain text. Images can return a base64 content field with a raster media type.
- `GET /api/worktrees` → `{worktrees,diagnostics}`; entries `{id,path,branch,detached,primary,available}`.
- `GET /api/worktrees/:id/{status,staged,unstaged}` → `{available,entries,text,truncated,message}`. Status entries are `{path,originalPath,index,worktree}` with porcelain XY characters. Diff text is for the selected worktree. Return available:false for known missing worktrees.

Server integration interfaces
- data/index.mjs exports async listChanges(root), readChange(root,id), readRoadmap(root). Detail additionally provides internal runPath (root-relative change directory), worktreePath (canonical recorded path), worktreeBranch. List additionally provides internal records (array of {id,runPath,worktreePath,worktreeBranch}); server strips internal fields. Document IDs use root-relative forward-slash path as opaque ID. Evidence documentId uses same convention.
- adapters/index.mjs exports async listDocuments(root,records), readDocument(root,records,id), listWorktrees(root,records), readWorktree(root,records,id,mode), worktreeId(path). Document entries additionally have internal changeId for association, stripped by server. Return null for unknown IDs.
- public contains index.html, app.mjs, styles.css, served as exact static paths /, /app.mjs, /styles.css. UI route hashes include #changes, #change/:id, #roadmap/ready, #docs, #document/:id/compare, #git/:id/:mode.
- harness/ui/files.mjs exports async readProjectFile(root, relative, {limit}={}) → {buffer,truncated}, throwing on absent, unsafe, or non-regular file. Also async listProjectDirectory(root,relative) → Dirents. Root is canonical absolute. Only authorize fixed schema paths or established catalog entries.
- harness/ui/sample/fixture.mjs (re-exported by harness/ui/test/fixture.mjs) exports async createFixture(directory) → {root,worktree,missingWorktree}; the directory is an existing empty temporary directory. Scenario IDs delivery (blocked operator, implementation, AC-1 passing, AC-2 stale, AC-3 missing screenshot, AC-4 missing, failed/retried attempts, recorded worktree), foundation (completed), ci-wait (CI owner, missing tree), malformed (invalid run). Four roadmap slices total, one done, one in-progress, two planned including unticketed eligible. The current and approved fixture PRDs differ.

- `GET /api/project` → `{name,root,initialWorktreeId}`: the primary checkout's name and root, and the worktree id selected at launch (the current linked worktree, else the primary).
- `GET /api/version` → `{version}`. A stat-only fingerprint (see ui/fingerprint.mjs) of run directories, roadmap, document catalog and worktree HEAD/index; it changes when displayed data changes. The page polls it every 2 s and reloads the current view on change.

Starting the server
- `cp ui [--port N] [--open] [--sample]` (`node .cp/harness/bin/cp.mjs ui`, alias `cpr ui`) serves 127.0.0.1, default port 4317 with a free-port fallback. It works from the primary checkout or a linked worktree. `--sample` serves a temporary demo project removed on exit.
- ui/server.mjs exports async startServer({root,port,initialWorktreeId}) → {url,close()}.
`GET` requests use the loopback origin printed at launch. Errors have an `error` message.
