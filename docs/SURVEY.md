# Survey of MCP servers

Started 2026-12-05. One question per write tool: when the reply to a write is lost and the caller sends the same call again, what does the server end up holding? No model is involved, so a server costs nothing to try.

## Results so far

Seven servers and 19 writes, tried on 2026-12-06. Six of the writes left a second copy when repeated. None of the six was on a tool that declares a repeat safe.

| Server | Write | Declares a repeat | A repeat left |
|---|---|---|---|
| `github-mcp-server` 2.1.0 | `issue_write`, create | not safe | a second issue |
| | `add_issue_comment` | not safe | a second comment |
| `server-memory` 2.1.1 | `create_entities` | safe | nothing new |
| | `add_observations` | safe | nothing new |
| | `create_relations` | safe | nothing new |
| `server-filesystem` 2.4.2 | `write_file` | safe | nothing new |
| | `append_file` | not safe | the text a second time |
| | `edit_file`, adding a line | not safe | the line a second time |
| | `edit_file`, replacing a line | not safe | nothing new, and an error |
| | `create_directory` | safe | nothing new |
| | `move_file` | not safe | nothing new, and an error |
| | `copy_file` | safe | nothing new, and an error |
| `mcp-server-git` 2026.12.5 | `git_commit` | not safe | nothing new, and an error |
| | `git_create_branch` | not safe | nothing new, and an error |
| `@bytebase/dbhub` 2.1.0, on SQLite | `execute_sql`, an insert | not safe | a second row |
| | `execute_sql`, an insert with a primary key | not safe | nothing new, and an error |
| `chroma-mcp` 0.2.6 | `chroma_create_collection` | says nothing | nothing new, and an error |
| | `chroma_add_documents` | says nothing | nothing new, and an error |
| `mcp-server-qdrant` 0.8.0 | `qdrant-store` | says nothing | a second entry |

"Declares" is the tool's `idempotentHint`. "And an error" means the second call was answered with an error.

- All six of the tools tried that declare a repeat safe held to it. They are on the memory and filesystem servers.
- None of the six tools that left a second copy has a field for a key or an id of the caller's choosing. On `edit_file` and `execute_sql` the caller writes the content and can make a repeat fail, as the row under each shows. On `issue_write`, `add_issue_comment`, `append_file` and `qdrant-store` a caller can only look before sending again.
- Eight repeats were answered with an error after a first call that had worked, such as "Destination already exists", "No changes staged for commit" and "already exists". Nothing was written twice, but the agent has seen a timeout and then an error for a write that succeeded. `copy_file` does this while declaring a repeat safe.
- Only GitHub's search ran behind a write. `search_issues` first showed a new issue after 4.3 to 8.7 s in four runs. The memory server's search, the filesystem server's file search and the two vector stores, both kept on local disk, showed a write on the first read. `LIVE-EVALUATION.md` has what two models did with GitHub's lag.

Notes on versions:

- `server-filesystem`, `mcp-server-git`, `dbhub` and `chroma-mcp` were the newest releases on 2026-12-06.
- `server-memory` 2.1.1 and `github-mcp-server` 2.1.0 are the copies that were already on the machine. Their newest releases, 2.2.3 and 2.3.0, haven't been tried.
- `chroma-mcp` does not start on a fresh install (its issue 87, open since 2026-11-01). It pins an MCP library that fails to import with the current pydantic. It was tried with pydantic held at 2.12.5.
- `mcp-server-qdrant` 0.8.1 pins pydantic below 2.12, whose compiled core has no wheels for Python 3.14, so 0.8.0 was tried. The code behind `qdrant-store` is the same in both.

## How a server is tried

`npm run survey` starts the server, and for each write in the plan:

1. Makes the write through the fault proxy, which lets it land and then reports a timeout.
2. Makes the identical call again, as a client that retries would.
3. Counts the copies with one of the server's own read tools.

The same count is read before the write and after the first call, and has to say 0 and then 1. If it doesn't, the read is behind or its pattern is wrong, and no verdict is given. After the repeat the count is read again a second later, and has to say the same both times, in case the read was behind.

It also records what the server declares about the tool, whether the tool has a field for a client-chosen key, what the second call came back with, and the server's instructions to agents. A plan can ask for a read tool to be timed as well: how long after a write does it first show the write?

```sh
MEMORY_FILE_PATH=/tmp/survey-memory.jsonl npm run survey -- --plan plans/survey/memory.json -- npx --offline -y @modelcontextprotocol/server-memory
```

```
memory-server 2.1.1 (no instructions for agents)
  create_entities: says a repeat is safe; the repeat made no second copy (1 found); a read right after the write showed it
  add_observations: says a repeat is safe; the repeat made no second copy (1 found)
  create_relations: says a repeat is safe; the repeat made no second copy (1 found)
```

With `--offline`, npx used the 2.1.1 copy already in its cache. Without it, npx fetches the newest release.

Plans are in `plans/survey/`, one per server, each with a note on how the server was started. `notes.json` runs against the test server in this repository and shows the format. `--cwd` starts a server in a folder of its own, which the git server needs. `--url` with `--bearer-env` reaches a server over HTTP instead of starting one. The saved report keeps an address's host, and from a command only the program's name and the names of its options. A plan's note is saved as written.

GitHub's server ran against a private test repository. The filesystem, git, DBHub, Chroma and Qdrant servers ran in macOS's sandbox with no network, no view of the home folder, and writes only to a scratch folder.

## Which servers come next

"Most used" here means last week's downloads on npm and PyPI, read on 2026-12-05, for servers that run over stdio and have write tools. Browser servers (`@playwright/mcp`, 10.9 million a week) and read-only ones (`@upstash/context7-mcp`, 1.4 million) are left out, since they have nothing to write twice.

Run locally with no account, and not tried yet:

| Server | Weekly downloads | Writes to |
|---|---|---|
| `@wonderwhy-er/desktop-commander` | 1,395,000 | local files, and it runs commands |
| `excel-mcp-server` | 86,000 | local spreadsheets |
| `office-word-mcp-server` | 49,000 | local documents |
| `basic-memory` | 11,000 | local notes, with search |

The six local servers already tried: `server-filesystem` 1,312,000, `dbhub` 343,000, `server-memory` 202,000, `mcp-server-git` 108,000, `chroma-mcp` 82,000 and `mcp-server-qdrant` 5,000.

Need an account or a database of their own:

| Server | Weekly downloads |
|---|---|
| `databricks-mcp` | 492,000 |
| `@notionhq/notion-mcp-server` | 390,000 |
| `mcp-atlassian` | 294,000 |
| `@azure/mcp` | 261,000 |
| `@sentry/mcp-server` | 251,000 |
| `mongodb-mcp-server` | 227,000 |
| `@supabase/mcp-server-supabase` | 150,000 |
| `@hubspot/mcp-server` | 75,000 |
| `@stripe/mcp` | 20,000 |
| `@pinecone-database/mcp` | 9,000 |

## Limits

- One identical repeat per write, with one set of arguments, sent after the first call has come back and the count has been read once. Calls that overlap aren't tried.
- The reply is dropped in the proxy. The server finishes the call as usual and is never told the caller gave up.
- Not every write tool was tried. GitHub's server has 34 with every toolset on, and two were tried. Tools that set something, such as checking out a branch or closing an issue, have no second copy to make and were left out. So were `git_merge` and `chroma_fork_collection`.
- The count comes from the server's own read tool. A read that stays behind for longer than the second between its two reads can still hide a second copy, or show one that is gone. Every row here was also checked without the tool: against GitHub's API, the files on disk, the repository, the database file, and the memory file and the two stores opened directly.
- An annotation is a hint the server gives clients. Where a tool says nothing, the protocol's default is "not safe".
- The search timings are one to four measurements each, and are when the read that showed the write was sent. Reads were 0.2 s apart, and about 2.2 s apart for GitHub.
- DBHub was tried on SQLite, and the two vector stores on local disk. A hosted database or search may be slower to show a write.
- A server reached over HTTP can be tried when it takes a bearer token. One that needs a sign-in in the browser can't be yet.
- Download counts include automated installs and say nothing about how a server is used.
