## Install

### Option 1: Quick Install

```bash
curl -H 'Cache-Control: no-cache' https://raw.githubusercontent.com/alert-d/alertd-claude/main/install.sh | sh
```

### Option 2: Manual Install

```bash
claude

/plugin marketplace add alert-d/alertd-claude

/plugin install alertd
```

### Setup

Then open Claude Code and configure your domain:

```bash
/alertd:setup
```


## Download our CLI

Download and install the CLI in one line. This detects your OS/architecture,
downloads the matching binary from the latest GitHub release, installs it as
`alertd`, and removes the macOS quarantine attribute automatically:

```bash
curl -fsSL -H 'Cache-Control: no-cache' https://raw.githubusercontent.com/alert-d/alertd-claude/main/install-cli.sh | sh
```

The installer asks before installing, then authenticates via your browser and
prints usage. After that:

```bash
alertd login          # authenticate (if you skipped it during install)
alertd "what is in my aws"
```

### Manual download

If you'd rather grab the binary directly from the
[releases page](https://github.com/alert-d/alertd-claude/releases/latest),
on macOS you'll need to remove the quarantine attribute:

```bash
xattr -d com.apple.quarantine ./alertd-mcp-macos-arm64
```