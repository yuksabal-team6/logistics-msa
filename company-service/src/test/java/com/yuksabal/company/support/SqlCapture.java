package com.yuksabal.company.support;

import org.hibernate.resource.jdbc.spi.StatementInspector;

import java.util.ArrayList;
import java.util.List;

// Hibernate가 실제로 보내는 SQL을 가로챈다 (hibernate.session_factory.statement_inspector로 등록)
// start()~stop() 사이에 같은 스레드에서 나간 SQL만 모은다. SQL은 바꾸지 않는다
public class SqlCapture implements StatementInspector {

    private static final ThreadLocal<List<String>> CAPTURED = new ThreadLocal<>();

    public static void start() {
        CAPTURED.set(new ArrayList<>());
    }

    public static List<String> stop() {
        List<String> sqls = CAPTURED.get();
        CAPTURED.remove();
        return sqls == null ? List.of() : sqls;
    }

    @Override
    public String inspect(String sql) {
        List<String> sqls = CAPTURED.get();
        if (sqls != null) {
            sqls.add(sql);
        }
        return sql;
    }
}
