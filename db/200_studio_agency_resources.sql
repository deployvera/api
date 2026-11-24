UPDATE plans AS p
SET cpu_limit = v.cpu, memory_mb = v.memory_mb, disk_gb = v.disk_gb, updated_at = NOW()
FROM (VALUES
    ('container-basic',    2.00, 2048, 10),
    ('container-standard', 3.00, 4096, 20)
) AS v(id, cpu, memory_mb, disk_gb)
WHERE p.id = v.id;
