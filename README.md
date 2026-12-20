# Graveyard Shift

> "Your old bugs aren't dead. We checked."

Graveyard Shift digs past bug fixes out of a repo's git history, puts each bug back (a "zombie"), and runs the tests. If they still pass, the zombie walks free. An overnight crew of Omega agents has Tirion write a test that kills it, proves the kill deterministically, and gets it past the SonarQube gate before merging.

Built for the Night Shift hackathon (WeMakeDevs x Sonar x Future AGI). Work in progress.

## Tools used
- Tirion (writes all product code and tests)
- Omega (`@future-agi/omega-*`) agents
- SonarQube Cloud
- Claude Code (planning, specs, review, docs)

License: Apache-2.0
