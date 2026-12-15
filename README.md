# fal Campaign Maker

A macOS desktop app (Electron + React + TypeScript) that builds complete
advertising campaigns through an agent-led interview: brief, concepts, master
designs, placement-specific static and video deliverables, chat-driven design
edits, and export to PNG, layered PSD and MP4. Generation runs on
[fal](https://fal.ai) models.

Masters are HyperFrames compositions: the model writes a validated
`campaign-design-v1` JSON document, which is compiled to HTML/GSAP and edited
in a WYSIWYG editor. Model output is never executed as code.

## Requirements

- macOS (Apple silicon), Node.js 22+, npm
- FFmpeg on `PATH` (video rendering)
- A fal API key

## Run

```bash
export FAL_KEY=your-fal-key   # or enter it in Settings; stored in the OS keychain
./run.sh                      # installs dependencies on first run, starts the dev app
```

Projects are stored in `./projects` in dev mode. `npm run package:mac` builds a
packaged app, which uses `~/Documents/fal Campaign Maker/projects`.

## Develop

```bash
npm run typecheck
npm test
npm run test:integration
```

## Docs

- [Product contract](docs/spec.md)
- [Photoshop / After Effects export](docs/adobe-handoff.md)
- Advertising design skill: [skills/advertising-design](skills/advertising-design/SKILL.md)
- Third-party licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

The fal name and logo are trademarks of fal.
