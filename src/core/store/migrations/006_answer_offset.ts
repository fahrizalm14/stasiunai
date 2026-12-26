export default `
ALTER TABLE messages ADD COLUMN answer_offset INTEGER CHECK (answer_offset >= 0);
`;
