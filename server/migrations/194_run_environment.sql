-- The environment a root run executed in: the runner image the agent container used (run_image_id, the
-- platform's own string) and the gate configuration its claim carried (run_gate_config, JSON text). The
-- driver reports both with the launch-observed session report; the root turn's row keeps the last known
-- value of each, and a null never erases one. Null = never reported.
alter table job
    add column if not exists run_image_id text,
    add column if not exists run_gate_config text;
