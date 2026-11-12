import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { StaffAccounts } from './staff.js';

// Manage staff logins on the server itself:
//   npm run staff -- add "Alice de Vries"
//   npm run staff -- list
//   npm run staff -- disable stf_...

const [command, ...args] = process.argv.slice(2);
const db = openDatabase(loadConfig().databasePath);
const staff = new StaffAccounts({ db });

try {
  if (command === 'add' && args.length > 0) {
    const created = staff.create(args.join(' '));
    console.log(`Created ${created.name} (${created.id}).`);
    console.log(`Their token, shown only now. Hand it over in person or through a password manager:\n\n  ${created.token}\n`);
  } else if (command === 'list') {
    for (const s of staff.list()) console.log(`${s.id}  ${s.disabled ? 'disabled' : 'active  '}  ${s.createdAt.slice(0, 10)}  ${s.name}`);
  } else if (command === 'disable' && args[0]) {
    staff.disable(args[0]);
    console.log(`Disabled ${args[0]}. Their token stops working immediately.`);
  } else {
    console.log('Usage: npm run staff -- add "Name" | list | disable <id>');
    process.exitCode = 1;
  }
} finally {
  db.close();
}
