import { Fragment, type ReactNode } from 'react';
import { isSafeUrl, parseMarkdown, type BlockNode, type InlineNode } from '@core/markdown';

function renderInline(nodes: InlineNode[]): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text': return node.value;
      case 'code_inline': return <code key={index}>{node.value}</code>;
      case 'strong': return <strong key={index}>{renderInline(node.children)}</strong>;
      case 'emphasis': return <em key={index}>{renderInline(node.children)}</em>;
      case 'link': {
        const previous = nodes[index - 1];
        // The shared parser treats image syntax as a literal bang followed by a link.
        const image = previous?.type === 'text' && previous.value.endsWith('!');
        const label = renderInline(node.label);
        if (image || !/^https:\/\//i.test(node.href) || !isSafeUrl(node.href)) {
          return <Fragment key={index}>{label}</Fragment>;
        }
        return <a key={index} href={new URL(node.href).href} target="_blank" rel="noopener noreferrer">{label}</a>;
      }
    }
  });
}

function renderBlock(block: BlockNode, key: number): ReactNode {
  switch (block.type) {
    case 'heading': {
      const Heading = `h${block.level}` as const;
      return <Heading key={key}>{renderInline(block.children)}</Heading>;
    }
    case 'paragraph': return <p key={key}>{renderInline(block.children)}</p>;
    case 'code_block': return <pre key={key}><code>{block.code}</code></pre>;
    case 'list': {
      const items = block.items.map((item, index) => <li key={index}>
        {renderInline(item.children)}
        {item.subList && renderBlock(item.subList, -1)}
        {item.continuation?.map((part, i) => Array.isArray(part)
          ? <p key={i}>{renderInline(part)}</p>
          : renderBlock(part, i))}
      </li>);
      return block.ordered ? <ol key={key} start={block.start}>{items}</ol> : <ul key={key}>{items}</ul>;
    }
    case 'table': return <table key={key}>
      <thead><tr>{block.headers.map((cell, i) => <th key={i} scope="col">{renderInline(cell.children)}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, i) => <tr key={i}>
        {row.map((cell, j) => <td key={j}>{renderInline(cell.children)}</td>)}
      </tr>)}</tbody>
    </table>;
  }
}

export function GitHubIssueMarkdown({ body }: { body: string }) {
  return <div className="github-issue-markdown">{parseMarkdown(body).children.map(renderBlock)}</div>;
}
