# Attaching clips to a pull request

GitHub has no API for comment attachments, and `https://github.com/user-attachments/assets/<uuid>`
is created only by the web editor. So: a browser where the user is signed in uploads the file, the
URL it returns goes into the comment body through `gh`.

## The browser

Use the plain `chrome-devtools` MCP's own Chrome (load its tools with ToolSearch: `new_page`,
`take_snapshot`, `upload_file`, `evaluate_script`). Its profile is persistent, so one sign-in lasts
across sessions, and it leaves CDP port 9222 free for the app being recorded.

1. `new_page` on the PR's URL.
2. Check the sign-in without navigating: `evaluate_script` with
   `() => document.querySelector('meta[name="user-login"]')?.content ?? null`.
3. `null` means signed out. Tell the user once: which tab, that they sign in there themselves, and
   that the work goes on meanwhile. **Never navigate that tab until they are signed in**: the login
   (often Google OAuth) runs in the same tab, and a navigation cuts it short. Never type credentials.
   Re-check with step 2 after each later stage.

## One file

Files must lie under the workspace root (`rc.sh collect <WORK> tmp/pr-<n>`); the tool refuses the
scratchpad and `/private/tmp`.

1. `take_snapshot`, find the comment form's button "Paste, drop, or click to add files", take its
   uid.
2. `upload_file` with that uid and one file path. It takes one file per call.
3. `evaluate_script` with the function below: it waits for the editor to hold the asset URL, returns
   it and empties the textarea, so nothing is ever posted from the browser.

```js
async () => {
    const ta = document.querySelector('#new_comment_field');
    for (let i = 0; i < 240; i++) {
        const v = ta.value;
        const m = v.match(/https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+/);
        if (m && !/Uploading/.test(v)) {
            const out = { url: m[0], value: v };
            ta.value = '';
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            return out;
        }
        await new Promise(r => setTimeout(r, 500));
    }
    return { timeout: true, value: ta.value };
}
```

Repeat per file and note which URL belongs to which clip (write them to `<WORK>/STATE.md` at once:
an uploaded asset stays valid unposted, but the mapping exists nowhere else). A snapshot uid can go
stale after an upload; take a new snapshot when `upload_file` rejects it.

## The comment

A bare video asset URL renders as a video player when it stands alone on a line or alone in a table
cell, and a PNG screenshot renders as an inline image with `![<alt>](<asset URL>)`, so a
`| flow / step | before | after |` table gives side-by-side players or images.

- **Shared path (preferred):** post or update the single UI check comment via `pr-deliver`, which
  adds the required `🤖 Agent <Model> <Version>:` prefix (`trezor-suite`'s
  `skills/github-write-actions/SKILL.md`) and the `<!-- suite-skills:ui-check -->` marker so every
  later run patches the same comment automatically:

```bash
bash ~/.claude/skills/pr-deliver/scripts/pr-deliver.sh comment \
  --work "$WORK" --from <checkout> --pr <n> --key ui-check \
  --agent "<Model> <Version>" --body-file <file>
```

- **Direct `gh` fallback:**
  - First post: `gh pr comment <n> --repo <owner>/<repo> --body-file <file>`, keep the comment id.
  - Later changes patch the same comment. Fetch the live body first and edit that, because bots and
    the user edit comments and descriptions too:

```bash
gh api repos/<owner>/<repo>/issues/comments/<id> --jq .body > "$TMPDIR/body.md"
```

then write the new body into a JSON file as `{"body": …}` and send it with `gh api -X PATCH
  repos/<owner>/<repo>/issues/comments/<id> --input <file.json>`.

- Verify the result: `gh api -H "Accept: application/vnd.github.full+json"
  repos/<owner>/<repo>/issues/comments/<id> --jq .body_html` must contain one `<video` per clip
  and one `<img` per screenshot.
- No severity labels; bare `#123` only for real issue or PR references.

## When the sign-in does not come

Keep going. The clips stay in `tmp/pr-<n>/` (gitignored), the comment can be posted without the
clips table and say that the clips are kept locally, and the final message lists the files and what
is missing on the PR. Upload them in whichever later turn the browser turns out to be signed in,
including clips from earlier flows.

## Afterwards

The upload browser's profile holds the user's GitHub session. Do not sign out and do nothing else on
the account. Close the tab when no more uploads are coming, or tell the user it is still open.
