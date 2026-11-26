import { Link } from 'react-router';
import { buttonClass, Panel } from '../components/ui';

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-md pt-8">
      <Panel title="404">
        <p className="mb-4 text-sm text-dim">
          <span className="text-danger">error:</span> no such page or directory
        </p>
        <Link to="/" className={buttonClass('ghost')}>
          cd ~/files
        </Link>
      </Panel>
    </div>
  );
}
