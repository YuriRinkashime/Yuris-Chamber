import { controlTemp } from '../../../services/tempVcService.js';

export default {
  name: 'tempvc',
  execute(i, client, [action, id]) {
    return controlTemp(i, action, id, null, ['rename', 'limit'].includes(action));
  },
};
