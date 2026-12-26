/** The locks live in storage, because the upgrade of the database needs them too. */
export { isLocked, tryLock, waitForLock, type ProcessLock } from '../storage/lock.ts';
