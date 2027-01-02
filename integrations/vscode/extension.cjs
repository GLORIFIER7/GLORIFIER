'use strict';
const vscode = require('vscode');
const {createCommands} = require('./commands.cjs');

exports.activate = context => {
  for (const [name, run] of Object.entries(createCommands(vscode))) context.subscriptions.push(vscode.commands.registerCommand(name, run));
};
exports.deactivate = () => {};
