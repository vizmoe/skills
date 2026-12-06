#!/usr/bin/env node
import { runCli } from "./runner.js";

const code = await runCli();
if (code !== 0) process.exitCode = code;
