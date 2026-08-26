import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { parser } from './parser.js';

const nodeText = (node, source) => source.slice(node.from, node.to);

const diagnosticsFor = (tree, source) => {
  const diagnostics = [];
  const cursor = tree.cursor();
  const visit = () => {
    if (cursor.type.isError) {
      diagnostics.push({
        code: 'DSL001',
        severity: 'error',
        message: 'Unexpected syntax.',
        from: cursor.from,
        to: cursor.to,
        line: source.slice(0, cursor.from).split('\n').length,
      });
    }
    if (cursor.firstChild()) {
      do visit();
      while (cursor.nextSibling());
      cursor.parent();
    }
  };
  visit();
  return diagnostics;
};

export const parseKnowledge = (source) => {
  const tree = parser.parse(source);
  const diagnostics = diagnosticsFor(tree, source);
  const features = [];
  const cursor = tree.cursor();

  const readFeature = () => {
    const feature = { id: '', includes: [], dependsOn: [], verifiedBy: [] };
    if (!cursor.firstChild()) return feature;
    do {
      if (cursor.name === 'Atom' && !feature.id) feature.id = nodeText(cursor, source);
      if (cursor.name === 'FeatureBody' && cursor.firstChild()) {
        do {
          const kind =
            cursor.name === 'Includes'
              ? 'includes'
              : cursor.name === 'DependsOn'
                ? 'dependsOn'
                : 'verifiedBy';
          if (cursor.firstChild()) {
            do {
              if (cursor.name === 'Atom') feature[kind].push(nodeText(cursor, source));
            } while (cursor.nextSibling());
            cursor.parent();
          }
        } while (cursor.nextSibling());
        cursor.parent();
      }
    } while (cursor.nextSibling());
    cursor.parent();
    return feature;
  };

  if (cursor.firstChild()) {
    do {
      if (cursor.name === 'Statement' && cursor.firstChild()) {
        do {
          if (cursor.name === 'Feature') {
            const feature = readFeature();
            if (feature.id) features.push(feature);
          }
        } while (cursor.nextSibling());
        cursor.parent();
      }
    } while (cursor.nextSibling());
  }
  return { features, diagnostics };
};

export const loadKnowledge = async (context, configuredPath = '.repo-context/knowledge.dsl') => {
  const path = resolve(context.rootDirectory, configuredPath);
  try {
    return { ...parseKnowledge(await readFile(path, 'utf8')), path: configuredPath };
  } catch (error) {
    if (error?.code === 'ENOENT') return { features: [], diagnostics: [], path: configuredPath };
    throw error;
  }
};
