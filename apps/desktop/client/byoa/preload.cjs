const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("localAgent", {
  call: (action, data) => ipcRenderer.invoke("byoa", action, data),
  listen: (fn) => ipcRenderer.on("progress", (_, value) => fn(value)),
});
