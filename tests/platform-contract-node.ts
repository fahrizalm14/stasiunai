import { createNodePlatform } from '../src/platform/node.js';
import { contractCases } from './platform-contract.js';

const name = process.argv[2] as keyof typeof contractCases;
await contractCases[name](createNodePlatform(), process.env.HOME!);
