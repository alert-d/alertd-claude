# AlertD for Claude Code

Ask Claude Code questions about your AWS environment. The answers come from your own AlertD install, which maps your AWS resources and how they connect.

Try asking:

- Which S3 buckets are publicly accessible?
- What's the blast radius if I delete security group sg-0abc123?
- Show me the RDS databases and what can reach them

You need AlertD running in your AWS account. You can start a free 30-day trial at [alertd.ai](https://www.alertd.ai).

## Install

In Claude Code, run:

```
/plugin install alertd --marketplace alert-d/alertd-claude
/alertd:setup
```

Setup asks for your AlertD address. Restart Claude Code, run `/mcp`, choose `alertd`, and sign in through your browser.

## What this plugin does

- **Writes one file.** Setup adds an `alertd` entry to `.mcp.json` in your project, with the address you enter.
- **Connects to your AlertD install.** Your questions go to the address you entered, using your own AlertD sign-in.
- **Sends answers to your AI model.** Claude Code passes AlertD's answers to the model you use, like any other tool result.

## Command-line tool (optional)

This repository also holds the source and installer for a separate `alertd` command-line tool. The plugin doesn't install or run it. See the [documentation](https://docs.alertd.ai/claude-code/installation).

## Help

Read the [documentation](https://docs.alertd.ai/claude-code/installation) or visit [alertd.ai](https://www.alertd.ai).
