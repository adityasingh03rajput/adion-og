---
title: Demo service install runbook
owner: ops
---

# Install Guide

Intro to installing the demo service. See the [config](#configuration) section
before changing any defaults.

## Installation

1. Clone the repo.
2. Run `make setup`.

```bash
make install
```

> [!WARNING]
> Do not run the installer as root.

## Configuration

| Key | Default |
| --- | --- |
| port | 8080 |
| host | localhost |

## Troubleshooting

Check the logs first. Most failures are port conflicts or a missing
virtualenv. More troubleshooting detail here about ports, venvs and logs.
