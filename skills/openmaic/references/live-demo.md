# Live Demo Mode

The OpenMAIC Live Demo (open.maic.chat) is the cloud edition — the version officially deployed and hosted by the OpenMAIC team, so no local setup is required. Use this when the user has an access code from open.maic.chat and wants to skip local setup.

## Access Code Setup

1. Read `accessCode` from skill config (`~/.openclaw/openclaw.json` → `skills.entries.openmaic.config.accessCode`).
2. If found, use it directly. Do not ask the user to paste the code into chat.
3. If not found, tell the user how to get an access code and where to put it:
   - Get your access code: sign in at https://open.maic.chat, click your account in the top-right corner, open "访问码设置" (access code settings), and generate a code (starts with `sk-`).
   - Add it to the config file: edit `~/.openclaw/openclaw.json` and set `skills.entries.openmaic.config.accessCode` to your access code.
   Wait for the user to confirm before continuing. Do not ask them to paste the code in chat.
4. Verify connectivity: `GET https://open.maic.chat/api/health` with `Authorization: Bearer <access-code>`
   - On success: confirm connection and proceed to generation.
   - On failure (401): access code is invalid, ask the user to check or regenerate at open.maic.chat and update the config file.
   - On failure (network): suggest checking network or trying local mode.

## Generating a Classroom

Follow the same generation flow as [generate-flow.md](generate-flow.md) with these differences:

- **Base URL**: `https://open.maic.chat` (hardcoded, not configurable)
- **Authorization**: Include header `Authorization: Bearer <access-code>` on all API requests
- **Classroom URL**: `https://open.maic.chat/classroom/{id}`

### Capabilities in Live Demo Mode

Optional features (web search, image and video generation, TTS) follow the Live Demo server's configuration; there are no request flags for them. To see which features a job is configured to attempt and which file types it can use, query `GET /api/generate-classroom/capabilities` on the Live Demo base URL (with the auth header). Send the same `Authorization` header on every request of the flow (uploads, submission, polls, deletions). The Live Demo instance may update on a different schedule than the local codebase: if the capabilities endpoint answers `404`, the instance predates this contract. For the same reason, retry a failed job with the request its `error` names when that differs from [generate-flow.md](generate-flow.md).

### Generation From Local Files in Live Demo Mode

Upload files as described here, not as in [generate-flow.md](generate-flow.md). Everything else about local files (confirm before reading them, submit their ids as `materialIds`, no URLs) is the same.

1. Upload each file as the raw request body (not multipart):

   ```bash
   curl -sS -H 'Authorization: Bearer <access-code>' \
     -H 'Content-Type: application/pdf' \
     -H 'X-Material-Filename: lecture-notes.pdf' \
     --data-binary @/path/to/lecture-notes.pdf \
     {url}/api/materials
   ```

   `{url}` is the base URL above. `Content-Type` is the file's MIME type; percent-encode the file name if it is not ASCII. The answer is `201` with the `materialId` to submit. `413` means the file is too large (`maxBytes` gives the limit), `415` that its type is not supported, `429` that the material library is full.
2. Optionally, poll `GET /api/materials/{materialId}` until `material.extraction.status` is `ready` (it is `extracting` before). `failed` comes with the reason in `error`; `POST /api/materials/{materialId}/extraction` tries again.
3. After the job reaches `succeeded`, or `failed` with no Retry planned, delete the uploads you no longer need with `DELETE /api/materials/{materialId}`. Do not delete them earlier: the job reads the files when it runs.

## Quota

- 10 generations per day, independent of web UI quota
- If generation returns 403 with `Daily quota exhausted`, inform the user of the daily limit and that it resets at midnight.

## Error Handling

| HTTP Status | Meaning | Action |
|-------------|---------|--------|
| 401 | Invalid access code | Ask user to check their code or generate a new one at open.maic.chat |
| 403 | Quota exhausted | Inform daily limit (10), suggest trying tomorrow |
| 500 | Server error | Suggest retrying later or switching to local mode |
