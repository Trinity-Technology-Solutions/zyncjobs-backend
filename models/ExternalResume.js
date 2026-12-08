import { DataTypes } from 'sequelize';
import { sequelize } from '../config/postgresql.js';

export default sequelize.define('ExternalResume', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  employerScope: { type: DataTypes.STRING, allowNull: false },
  digest: { type: DataTypes.STRING(64), allowNull: false },
  fileName: { type: DataTypes.STRING, allowNull: false },
  file: { type: DataTypes.BLOB, allowNull: false },
  reports: { type: DataTypes.JSONB, allowNull: false },
}, {
  tableName: 'external_resumes',
  indexes: [{ unique: true, fields: ['employerScope', 'digest'] }],
});
