---
type: team
id: office
name: Office
lead: persona
gates: [discuss, ship]
notify: [gate, blocker]
budget: {mode: per-phase, default: 10}
updated: 2026-11-27
members:
  - id: persona
    name: Chief of Staff
    role: Team lead
    agent: persona
    model: inherit
    effort: inherit
    stage: [all]
    skills: []
    voice: ''
    paused: false
  - id: assistant
    name: Assistant
    role: Keeps the lists
    agent: assistant
    provider: claude
    model: inherit
    effort: inherit
    stage: [all]
    skills: []
    voice: ''
    paused: false
---

# Office team

The Chief of Staff's team (agents-chat D30): its lead is `agent: persona`, so its members are the Agents list's AGENTS.
