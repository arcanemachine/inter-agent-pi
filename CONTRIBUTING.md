# Contributing to inter-agent-pi

## Local setup

Clone the repository and install Python and Node dependencies:

```bash
git clone https://github.com/arcanemachine/inter-agent-pi
cd inter-agent-pi
uv sync --locked
npm ci
```

Run Pi directly from the checkout using its local helper instead of Pi's managed environment (Pi loads `src/index.ts` directly):

```bash
INTER_AGENT_PI_HELPER="$PWD/.venv/bin/inter-agent-pi" pi -e "$PWD"
```

You can also point `interAgent.projectPaths` in `.pi/settings.json` at the checkout path. When testing, use a separate `port` and `dataDir` so you do not disturb a running bus on port `16837`.

## Checks

Run the full package gate from the repository root:

```bash
scripts/run-checks.sh
```

This runs TypeScript tests, typecheck, build, Prettier check, Python pytest, Ruff, Black, Mypy, packaging, and artifact validation.

## More docs

- [`src/inter_agent_pi/README.md`](src/inter_agent_pi/README.md): Python helper CLI details
- [`CHANGELOG.md`](CHANGELOG.md): released changes
- [Core security model](https://github.com/arcanemachine/inter-agent-core/blob/main/SECURITY.md): security model and limits
