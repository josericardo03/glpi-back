-- Usuários internos importados do AD: login de rede e o setor como vem do AD.
ALTER TABLE solicitantes ADD COLUMN IF NOT EXISTS login VARCHAR(100);
-- Texto original do campo "department" do AD, guardado mesmo quando não corresponde a um departamento.
ALTER TABLE solicitantes ADD COLUMN IF NOT EXISTS setor_ad VARCHAR(255);
CREATE INDEX IF NOT EXISTS idx_solicitantes_login ON solicitantes (id_cliente, lower(login));
