import type { Root } from 'hast'
import Markdown, { type Components, type Options } from 'react-markdown'
import raw from 'rehype-raw'
import sanitize, { type Options as Schema } from 'rehype-sanitize'

// Card markup is presentation only. Never copy IDs, classes, event handlers or arbitrary URL attributes.
const schema: Schema = {
  tagNames: [
    'a',
    'b',
    'blockquote',
    'br',
    'code',
    'del',
    'details',
    'div',
    'em',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'img',
    'kbd',
    'li',
    'mark',
    'ol',
    'p',
    'pre',
    's',
    'section',
    'small',
    'span',
    'strong',
    'sub',
    'summary',
    'sup',
    'table',
    'tbody',
    'td',
    'th',
    'thead',
    'tr',
    'u',
    'ul',
  ],
  attributes: { '*': ['style'], a: ['href'], img: ['src', 'alt'], details: ['open'], ol: ['start'] },
  protocols: { href: ['https', 'http'], src: ['https'] },
  strip: ['script', 'style', 'iframe', 'object', 'svg', 'math', 'template', 'head', 'noscript', 'textarea'],
}

const visual = new Set([
  'color',
  'background-color',
  'background-image',
  'font-family',
  'font-style',
  'font-weight',
  'font-size',
  'text-align',
  'text-decoration',
  'text-shadow',
  'line-height',
  'letter-spacing',
  'border',
  'border-left',
  'border-right',
  'border-top',
  'border-bottom',
  'border-radius',
  'box-shadow',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'display',
  'flex-wrap',
  'justify-content',
  'align-items',
  'gap',
  'width',
  'max-width',
])

// Parse declarations in a detached CSSOM. Only serialize known properties and color/gradient functions.
function inlineStyle(input: string, css: CSSStyleDeclaration) {
  if (input.length > 4096) return ''
  css.cssText = input
  const result: string[] = []
  for (const key of visual) {
    const value = css.getPropertyValue(key)
    if (!value || /[\\;{}!]|\/\*|(?:^|[^\w.])-?\d{4}/.test(value)) continue
    if (/\(/.test(value.replace(/\b(?:rgba?|hsla?|linear-gradient|radial-gradient)\(/gi, ''))) continue
    if (key === 'display' && !['flex', 'inline-flex', 'inline', 'block', 'inline-block', 'grid'].includes(value))
      continue
    result.push(`${key}:${value}`)
  }
  return result.join(';')
}

function styles() {
  return (root: Root) => {
    const css = document.createElement('span').style
    const pending = [...root.children]
    while (pending.length) {
      const node = pending.pop()
      if (node?.type !== 'element') continue
      const { style } = node.properties
      if (typeof style === 'string') node.properties.style = inlineStyle(style, css)
      for (const child of node.children) pending.push(child)
    }
  }
}

const plugins: Options['rehypePlugins'] = [raw, [sanitize, schema], styles]

export default function RichText({ text, components }: { text: string; components: Components }) {
  return (
    <div className="rich-message">
      <Markdown rehypePlugins={plugins} components={components}>
        {text}
      </Markdown>
    </div>
  )
}
