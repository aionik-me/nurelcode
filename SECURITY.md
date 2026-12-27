# Reporting a security issue

Contact the [NurelCode maintainer](https://github.com/aionik-me) privately. If the repository offers **Security → Report a vulnerability**, use that form. Otherwise ask the maintainer for a private channel before sharing details. Keep sensitive information out of public issues, pull requests and attachments.

Include the NurelCode version, operating system, affected feature and steps to reproduce in a disposable project. Describe what happened and what you expected. Replace private paths, provider addresses, usernames, project identifiers and data with examples. Never send live credentials, pairing codes, session databases, raw logs or a copy of your `.nurel` directory.

## Before running a project

- **Work in a trusted directory.** Agents can execute commands and change files with the permissions of your account. Review project instructions and local configuration before delegating. Use an isolated environment for unfamiliar projects.
- **Review permissions.** Check `/permissions` and `/production`. Approval prompts help you review actions. Git worktrees separate changes. Neither provides operating system isolation.
- **Choose providers deliberately.** Model requests can include prompts, code, command output and attachments. Vision and voice features can send images, audio or text to configured providers. Check what each provider retains.
- **Protect remote access.** Treat pairing links, QR codes and temporary browser URLs as private. Verify the pairing digits and revoke unused devices. Keep the runtime server local unless you have configured access controls for the network where it runs.

Read the [workspace guide](docs/workspace/README.md), [team safety guide](docs/team-safety/README.md), [phone guide](docs/mobile/README.md) and [project deletion limits](docs/guide/project-clear.md).
