// Preload for the Apple sign-in window: exposes ONE close control to the
// injected Close button. No credentials, no tokens, no Node access in the
// page — the page can only ask the main process to close the sign-in window.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("deckypod", {
  closeSignIn: () => ipcRenderer.send("deckypod-close-signin"),
});
