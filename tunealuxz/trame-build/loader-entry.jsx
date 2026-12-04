import { createRoot } from 'react-dom/client';
import DitherTrailLoader from '@trame/pro/dither-trail-loader';

export function mountBootLoader(node, color) {
  const root = createRoot(node);
  root.render(<DitherTrailLoader path="vague" cells={40} speed={25} size={118} color={color} />);
  return () => root.unmount();
}
