#!/usr/bin/env node

import { runCli } from '@hamedb89/repo-context/internal-cli';

process.exitCode = await runCli(process.argv.slice(2));
