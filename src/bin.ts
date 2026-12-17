#!/usr/bin/env node
// Point d'entrée de la commande owl-bank-sync.
import { runCli, terminalPrompt } from "./cli.ts";

const exitCode = await runCli(
  process.argv.slice(2),
  { environment: process.env },
  {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    prompt: terminalPrompt,
  },
);
// « serve » garde le processus en vie : on ne quitte que pour les autres commandes.
if (process.argv[2] !== "serve" || exitCode !== 0) {
  process.exitCode = exitCode;
}
