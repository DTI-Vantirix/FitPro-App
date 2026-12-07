/** A note left by account deletion for the sign-in screen: the deleted account still had a
 * subscription bought in the app, which only the person can cancel, with Apple. Kept in
 * memory only, and read once. */
let stillBilled = false;

export function noteStillBilled(): void {
  stillBilled = true;
}

/** True once after a deletion that left an Apple subscription running; false from then on. */
export function takeStillBilled(): boolean {
  const noted = stillBilled;
  stillBilled = false;
  return noted;
}
