module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('applications', 'screeningAnswers', {
      type: Sequelize.JSONB,
      defaultValue: [],
    });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn('applications', 'screeningAnswers');
  },
};
