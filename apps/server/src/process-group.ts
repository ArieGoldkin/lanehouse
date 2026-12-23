// The caller must have spawned this PID as a detached process group leader.
export function detachedGroupStopper(pid: number | undefined, onError: (error: unknown) => void) {
  const stop = () => {
    // Stay within the positive signed PID range so negation cannot target a special group.
    if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fff_ffff) return;
    const group = pid;
    pid = undefined;
    try {
      process.kill(-group, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") onError(error);
    }
  };
  stop.disarm = () => { pid = undefined; };
  return stop;
}
