# Versatile

Versatile is a fiction writing studio built for long-form drafting, story bible organization, What-If divergence branching, selective scene merging with snapshot rollback, and manuscript compilation to DOCX, EPUB, Markdown, PDF, and RTF.

## What You Can Do Right Away

Open Versatile and either create a new project, import an existing manuscript (`.txt`, `.md`, `.docx`, `.epub`, or `.html`), or load the built-in sample story to explore the workspace immediately—no sign-in is required for manual writing, branching, comparison, snapshot restore, or export.

- **Draft and organize**: Write chapters and scenes in a distraction-free rich-text editor, track word goals and streaks, and maintain characters, locations, plot threads, timelines, and relationship graphs.
- **Explore What-If branches**: Fork your book at any scene, keep prose and story knowledge isolated per branch, compare before-and-after changes, selectively merge chosen scenes back into the main manuscript with automatic pre-merge snapshots, and roll back any merged scene from snapshot history.
- **Compile manuscripts locally**: Export your book in narrative order to Markdown, Word (`.docx`), EPUB 3 (`.epub`), PDF, or RTF directly in the browser.

## Connecting Your Nimi PC

When you trigger an AI action (scene or chapter drafting, What-If branch planning/rewriting, editorial review, or semantic retrieval) or choose to sync your library to your Nimi PC, Versatile opens Nimi Center so you can sign in and connect your authorized Nimi PC Runtime.

- **AI model slots**: Configure models in Nimi Center for **Prose Writing** (`writing`), **Planning & Structure** (`planning`), **Consistency & Review** (`review`), and optionally **Semantic Retrieval** (`embedding`) and **Option Probability Judge** (`decision`).
- **No app-managed API keys**: Model credentials, routing, and local-only constraints are controlled by your Nimi PC Runtime rather than stored inside Versatile.

## Data Storage & Privacy

- **Before connecting (Guest mode)**: Drafts and projects are saved locally in an isolated browser database (`versatile-guest`). They are never synced to a Nimi PC automatically.
- **After connecting (Nimi PC library)**: Versatile switches to an account-isolated working database backed by Nimi Runtime managed storage (`scope.client.storage` for bounded indexes and manifests, `scope.client.assets` for chapter prose, knowledge digests, and snapshots with atomic `expectedSha256` updates).
- **Explicit guest import**: If you wrote drafts before signing in, Versatile asks once whether you want to import them into your connected Nimi PC library or leave/discard them. Guest data is never silently merged into an authenticated account.
- **Sign-out and revocation**: Signing out, switching accounts, or revoking access clears the private working database and in-memory stores.

## Known Limits

- Versatile runs in single-user local mode on Nimi; the upstream multi-user .NET collaboration server is not included.
- Desktop (`managed-web`) and Hosted Web (`web`) use separate Nimi Runtime registrations; move books between separate registrations via project backup export/import.
- Optional embedding retrieval and option-probability evaluation depend on the capabilities configured in your Nimi PC Runtime and gracefully degrade when unconfigured.

## Help & Upstream Attribution

- Upstream project: https://github.com/yosrikhiari/Versatile
- Nimi platform documentation and support: https://nimi.ai
