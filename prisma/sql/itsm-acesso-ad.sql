-- Login pela conta da rede (AD) com pedido de acesso aprovado por um administrador.
ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS ck_usuario_status;
ALTER TABLE usuarios ADD CONSTRAINT ck_usuario_status
    CHECK (status IN ('ATIVO', 'DESATIVADO', 'PENDENTE_CONFIRMACAO', 'RECUSADO'));

-- LOCAL: entra com e-mail e senha do GLPI. AD: entra com o login e a senha da rede (a senha não fica aqui).
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS origem VARCHAR(20) NOT NULL DEFAULT 'LOCAL';
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS login_ad VARCHAR(100);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS id_externo_ad VARCHAR(255);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS pedido_motivo VARCHAR(500);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS decisao_motivo VARCHAR(500);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS data_decisao TIMESTAMPTZ;
ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS ck_usuario_origem;
ALTER TABLE usuarios ADD CONSTRAINT ck_usuario_origem CHECK (origem IN ('LOCAL', 'AD'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_usuarios_id_externo_ad ON usuarios (id_cliente, id_externo_ad) WHERE id_externo_ad IS NOT NULL;
