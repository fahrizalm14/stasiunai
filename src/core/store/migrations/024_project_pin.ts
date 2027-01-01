export default `
ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1));

-- The project dialog no longer offers remote mode, so a stored choice could not be turned off again.
UPDATE projects SET remote = 0 WHERE remote = 1;
`;
