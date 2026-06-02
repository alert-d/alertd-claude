#!/bin/bash
set -e

echo "AlertD - Claude Code Plugin Installer"
echo "======================================"

echo "Adding alertd marketplace..."
claude plugin marketplace add alert-d/alertd-claude

echo "Installing alertd plugin..."
claude plugin install alertd@alertd --scope user

echo ""
echo "Done! Configuring your AlertD domain..."
echo ""

# Domain can be passed as the first argument; otherwise prompt for it. Read
# from the terminal even when the script is piped via `curl ... | sh`.
DOMAIN="$1"
if [ -z "$DOMAIN" ]; then
  if [ -r /dev/tty ]; then
    printf "Enter your AlertD domain (e.g. mycompany.alertd.ai): "
    read -r DOMAIN < /dev/tty
  else
    printf "Enter your AlertD domain (e.g. mycompany.alertd.ai): "
    read -r DOMAIN
  fi
fi

if [ -n "$DOMAIN" ]; then
  echo "Setting up AlertD domain: $DOMAIN"
  claude "run /alertd:setup and set domain as $DOMAIN"
else
  echo "No domain entered — you can configure it later by running /alertd:setup"
  claude "run /alertd:setup"
fi
