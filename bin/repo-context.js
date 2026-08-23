#!/usr/bin/env node

import { runCli } from '../packages/repo-context/src/cli.js'

process.exitCode = await runCli(process.argv.slice(2))
