# Security

Report a security problem privately: on the repository's **Security** tab, choose **Report a vulnerability**. Please do
not open a public issue for it. There is no email address for reports.

Say what you did, what happened, which commit you ran, and what someone could do with it. Leave out real tokens and
private data.

Lanehouse is early software with one maintainer. There is no promised response time, and only the newest commit on
`main` gets fixes.

What Lanehouse keeps a chat from, and what it does not, is in [docs/isolation.md](docs/isolation.md). The isolation of
chats is a fence against mistakes and injected instructions, not an operating-system boundary. A limit listed there is
known; a way past the fence that is not listed there is worth a report.
