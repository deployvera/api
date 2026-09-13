-- Keep the launch catalogue realistic for the current production node.
-- disk_gb is a maximum entitlement; it does not preallocate host storage.
UPDATE plans
SET disk_gb = CASE id
    WHEN 'container-basic' THEN 5
    WHEN 'container-standard' THEN 10
    WHEN 'container-pro' THEN 15
  END,
  updated_at = NOW()
WHERE id IN ('container-basic', 'container-standard', 'container-pro');

-- Existing non-complimentary services must show the same entitlement as their plan.
-- Complimentary/admin services deliberately keep NULL (unlimited) limits.
UPDATE services
SET disk_gb = CASE plan_id
    WHEN 'container-basic' THEN 5
    WHEN 'container-standard' THEN 10
    WHEN 'container-pro' THEN 15
  END,
  updated_at = NOW()
WHERE plan_id IN ('container-basic', 'container-standard', 'container-pro')
  AND disk_gb IS NOT NULL;
