# Blackboard Architecture — Robotics Coordination (Real-time)

This demo shows **robotics decision-making coordination through a shared knowledge base** (PostgreSQL).

## Run
```bash
docker compose up --build
```
UI: http://localhost:3000

## What's new (real-time)
- **SSE stream** at `/api/stream` to see backend operations live
- **Execution engine** that moves robots step-by-step along planned paths
- UI controls: Start/Stop/Step execution + speed

## Typical flow
1) Add Task (and optionally obstacles)
2) Click **Tick Once** (creates proposals + decision + planned paths)
3) Click **Start Execution** → robots move on the 24×24 board in real time

## Full reset
UI: Reset System, or:
```bash
docker compose down -v
```
