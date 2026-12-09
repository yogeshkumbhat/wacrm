/** Runs once when the server starts (Next.js instrumentation hook). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  // Only on the instance that receives the WhatsApp webhook: two instances on
  // one database would both answer the same customer.
  if (process.env.AI_RECOVER_ON_BOOT !== '1') return
  // Answer customers whose reply was lost to the restart that just happened.
  // Wait for the restart to settle (and the webhook to resume) first.
  setTimeout(() => {
    import('./lib/ai/recover-replies')
      .then((m) => m.recoverLostReplies())
      .then((n) => n && console.info(`[ai recover] re-sent ${n} lost repl${n === 1 ? 'y' : 'ies'}`))
      .catch((err) => console.error('[ai recover] failed:', err))
  }, 30_000).unref?.()
}
