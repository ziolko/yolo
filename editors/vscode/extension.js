// VS Code extension: starts the language server (build/lsp) and connects it to the editor.
'use strict';

const path = require('path');
const vscode = require('vscode');
const { LanguageClient } = require('vscode-languageclient/node');

let client;

function activate() {
  const set = vscode.workspace.getConfiguration('yolo').get('serverPath');
  const folders = vscode.workspace.workspaceFolders;
  // Without the setting: the server built in the open folder (the compiler repository).
  const command = set || (folders ? path.join(folders[0].uri.fsPath, 'build', 'lsp') : 'lsp');
  client = new LanguageClient('yolo', 'yolo', { command, args: [] }, { documentSelector: [{ scheme: 'file', language: 'yolo' }] });
  client.start();
}

function deactivate() {
  return client ? client.stop() : undefined;
}

module.exports = { activate, deactivate };
