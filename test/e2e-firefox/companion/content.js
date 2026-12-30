/**
 * Smoke-lane companion content script: a page load is an event, and this
 * event page only runs on events. The message's only job is to exist — it
 * wakes the background, whose top-level code then opens WoTched's popup.
 */
browser.runtime.sendMessage({ wake: true }).catch(() => {});
