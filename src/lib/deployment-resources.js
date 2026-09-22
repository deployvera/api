/**
 */
  const count = Math.max(1, Math.trunc(Number(deploymentCount) || 1));
  const divide = (value, precision = 0) => {
    if (value == null) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const factor = 10 ** precision;
    return Math.floor((numeric / count) * factor) / factor;
  };


  // Coolify/Docker cannot enforce a useful zero-sized allocation.  Refuse the
  // operation instead of silently creating an effectively unlimited workload.
  if (service.cpu_limit != null && (!cpus || cpus < 0.05)) {
    throw new Error("SERVICE_CPU_ALLOCATION_TOO_SMALL");
  }
  if (service.memory_mb != null && (!memoryMb || memoryMb < 64)) {
    throw new Error("SERVICE_MEMORY_ALLOCATION_TOO_SMALL");
  }
  if (service.disk_gb != null && (!diskGb || diskGb < 1)) {
    throw new Error("SERVICE_DISK_ALLOCATION_TOO_SMALL");
  }

}
