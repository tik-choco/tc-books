#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { run } from './app.ts';
import { nodeIo } from './io.ts';

process.exitCode = await run(process.argv.slice(2), nodeIo());
